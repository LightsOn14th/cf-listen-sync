import type { ClockSync } from '../shared/clock'
import { VOICE_FLAG_START, decodeVoicePacket, type VoicePacket } from '../shared/protocol'

/**
 * Live microphone numbers for a diagnostics readout.
 *
 * @since  [NEXT_VERSION]
 */
export interface VoiceDiagnostics {
    /** `pending` until the decoder check finishes. */
    decoder: 'pending' | 'webcodecs' | 'unsupported'
    live: boolean
    packets: number
    lateFrames: number
    /** Frames skipped because the audio context was not running. */
    skippedFrames: number
    /** Loudest decoded frame of the last talk spurt, in dBFS. */
    decodedPeakDb: number | null
    delayMs: number | null
}

// Music level while the microphone is heard (about -8 dB).
const DUCK_GAIN = 0.4
const DUCK_ATTACK_S = 0.05
const DUCK_RELEASE_S = 0.2

// How long the music stays down after the last voice frame.
const DUCK_HOLD_S = 0.8

// Delay between capture on the Pi and playback here. Chosen per talk spurt
// from recent arrival times, so a slow connection gets a longer delay rather
// than gaps.
const DEFAULT_DELAY_MS = 700
const MIN_DELAY_MS = 300
const MAX_DELAY_MS = 2_000
const DELAY_MARGIN_MS = 150
const DELAY_STEP_MS = 200
const LATE_FRAMES_BEFORE_STEP = 3
const LATENESS_HISTORY = 100

// A gap this long between packets starts a new talk spurt.
const SPURT_GAP_MS = 500

// A frame scheduled closer to now than this is dropped as late.
const SCHEDULE_MARGIN_S = 0.02

/**
 * Plays live microphone audio from the relay over the show music.
 *
 * Voice packets carry Opus frames stamped with the relay time they were
 * captured. Each talk spurt is anchored once to AudioContext time at capture
 * time plus a delay, and its frames are placed back to back from there, so
 * every listener hears the voice at the same moment and without clicks
 * between frames. While voice is heard, the music bus is turned down.
 *
 * Voice is independent of the song: it plays whether or not a song is
 * playing, and anything that goes wrong here drops voice only.
 *
 * @since  [NEXT_VERSION]
 */
export class VoicePlayer {
    private readonly context: AudioContext
    private readonly output: AudioNode
    private readonly musicBus: GainNode
    private readonly clock: ClockSync
    private readonly contextTimeAt: ( localMs: number ) => number
    private readonly onLive: ( live: boolean ) => void

    private decoder: AudioDecoder | null = null
    private decoderState: VoiceDiagnostics['decoder'] = 'pending'
    private readonly scheduled = new Map<number, number>()
    private nextTimestamp = 0

    private spurtAt: number | null = null
    private spurtAnchor = 0
    private spurtLate = 0
    private lastFrameEndAt = 0
    private delayMs = DEFAULT_DELAY_MS
    private readonly lateness: number[] = []

    private ducked = false
    private voiceEndContextTime = 0
    private closed = false

    private diag = {
        packets: 0,
        lateFrames: 0,
        skippedFrames: 0,
        decodedPeakDb: null as number | null,
    }

    /**
     * @since  [NEXT_VERSION]
     *
     * @param  {object}  options  Audio graph and clocks shared with the player.
     */
    constructor( options: {
        context: AudioContext
        output: AudioNode
        musicBus: GainNode
        clock: ClockSync
        contextTimeAt: ( localMs: number ) => number
        onLive: ( live: boolean ) => void
    } ) {
        this.context = options.context
        this.output = options.output
        this.musicBus = options.musicBus
        this.clock = options.clock
        this.contextTimeAt = options.contextTimeAt
        this.onLive = options.onLive

        void this.setUpDecoder()
    }

    /**
     * Current voice diagnostics.
     *
     * @since  [NEXT_VERSION]
     *
     * @return {VoiceDiagnostics}
     */
    get diagnostics(): VoiceDiagnostics {
        return {
            decoder: this.decoderState,
            live: this.ducked,
            packets: this.diag.packets,
            lateFrames: this.diag.lateFrames,
            skippedFrames: this.diag.skippedFrames,
            decodedPeakDb: this.diag.decodedPeakDb,
            delayMs: this.spurtAt === null ? null : this.delayMs,
        }
    }

    /**
     * Handle one binary message from the relay.
     *
     * @since  [NEXT_VERSION]
     *
     * @param  {ArrayBuffer}  data  Binary message.
     * @return {void}
     */
    push( data: ArrayBuffer ): void {
        if ( this.closed ) {
            return
        }

        const packet = decodeVoicePacket( data )

        if ( ! packet ) {
            return
        }

        this.diag.packets++

        if ( ! this.clock.ready ) {
            return
        }

        this.recordLateness( this.clock.toRelay( performance.now() ) - packet.at )

        if ( packet.frames.length === 0 ) {
            return
        }

        // A suspended context has a frozen clock: frames scheduled on it would
        // never play, and the music would stay turned down. Skip them; the
        // player resumes the context and the next spurt plays normally.
        if ( this.context.state !== 'running' ) {
            this.diag.skippedFrames += packet.frames.length
            this.spurtAt = null

            return
        }

        const decoder = this.readyDecoder()

        if ( ! decoder ) {
            return
        }

        const newSpurt = this.spurtAt === null
            || ( packet.flags & VOICE_FLAG_START ) !== 0
            || packet.at - this.lastFrameEndAt > SPURT_GAP_MS

        if ( newSpurt ) {
            this.startSpurt( packet.at )
        }

        this.queueFrames( decoder, packet )
    }

    /**
     * Release the music duck once the voice has been quiet for a moment.
     * Called from the player's periodic check.
     *
     * @since  [NEXT_VERSION]
     *
     * @return {void}
     */
    tick(): void {
        // Paused audio never reaches the end of the voice; do not report it
        // as live.
        if ( this.ducked && this.context.state !== 'running' ) {
            this.ducked = false
            this.onLive( false )

            return
        }

        if ( this.ducked && this.context.currentTime > this.voiceEndContextTime + DUCK_HOLD_S ) {
            this.setMusicGain( 1, this.context.currentTime, DUCK_RELEASE_S )
            this.ducked = false
            this.onLive( false )
        }
    }

    /**
     * Stop decoding and restore the music level.
     *
     * @since  [NEXT_VERSION]
     *
     * @return {void}
     */
    close(): void {
        this.closed = true
        this.scheduled.clear()

        try {
            this.decoder?.close()
        } catch {
            // Already closed.
        }

        this.decoder = null

        if ( this.ducked ) {
            this.ducked = false
            this.onLive( false )
        }
    }

    private async setUpDecoder(): Promise<void> {
        if ( typeof AudioDecoder === 'undefined' ) {
            this.decoderState = 'unsupported'

            return
        }

        try {
            const support = await AudioDecoder.isConfigSupported( { codec: 'opus', sampleRate: 48_000, numberOfChannels: 1 } )

            this.decoderState = support.supported ? 'webcodecs' : 'unsupported'
        } catch {
            this.decoderState = 'unsupported'
        }
    }

    /**
     * The decoder, created on first use and again after an error.
     */
    private readyDecoder(): AudioDecoder | null {
        if ( this.decoderState !== 'webcodecs' ) {
            return null
        }

        if ( this.decoder && this.decoder.state === 'configured' ) {
            return this.decoder
        }

        try {
            const decoder = new AudioDecoder( {
                output: ( data ) => this.onDecoded( data ),
                error: ( error ) => {
                    console.error( 'listen-sync: voice decoder error', error )
                    this.scheduled.clear()
                },
            } )

            decoder.configure( { codec: 'opus', sampleRate: 48_000, numberOfChannels: 1 } )
            this.decoder = decoder
            this.scheduled.clear()

            return decoder
        } catch ( error ) {
            console.error( 'listen-sync: voice decoder unavailable', error )
            this.decoderState = 'unsupported'

            return null
        }
    }

    private startSpurt( at: number ): void {
        this.diag.decodedPeakDb = null
        this.delayMs = this.chooseDelay()
        this.spurtAt = at
        this.spurtLate = 0
        this.spurtAnchor = this.contextTimeAt( this.clock.toLocal( at + this.delayMs ) )
    }

    private chooseDelay(): number {
        if ( this.lateness.length < 5 ) {
            return DEFAULT_DELAY_MS
        }

        const recent = [ ...this.lateness ].sort( ( a, b ) => a - b )
        const high = recent[ Math.floor( recent.length * 0.95 ) ]

        return Math.min( MAX_DELAY_MS, Math.max( MIN_DELAY_MS, Math.round( high + DELAY_MARGIN_MS ) ) )
    }

    private recordLateness( ms: number ): void {
        if ( ! Number.isFinite( ms ) ) {
            return
        }

        this.lateness.push( ms )

        if ( this.lateness.length > LATENESS_HISTORY ) {
            this.lateness.shift()
        }
    }

    private queueFrames( decoder: AudioDecoder, packet: VoicePacket ): void {
        const spurtAt = this.spurtAt ?? packet.at

        packet.frames.forEach( ( frame, index ) => {
            const frameAt = packet.at + index * packet.frameMs
            const when = this.spurtAnchor + ( frameAt - spurtAt ) / 1000

            this.lastFrameEndAt = frameAt + packet.frameMs

            if ( when < this.context.currentTime + SCHEDULE_MARGIN_S ) {
                this.onLateFrame()

                return
            }

            const timestamp = this.nextTimestamp

            this.nextTimestamp += packet.frameMs * 1000
            this.scheduled.set( timestamp, when )

            try {
                decoder.decode( new EncodedAudioChunk( { type: 'key', timestamp, data: frame } ) )
            } catch ( error ) {
                this.scheduled.delete( timestamp )
                console.error( 'listen-sync: voice decode failed', error )
            }
        } )
    }

    /**
     * Too many late frames in one spurt: lengthen the delay and re-anchor.
     * This leaves a short gap once instead of dropping audio repeatedly.
     */
    private onLateFrame(): void {
        this.diag.lateFrames++
        this.spurtLate++

        if ( this.spurtLate >= LATE_FRAMES_BEFORE_STEP && this.spurtAt !== null && this.delayMs < MAX_DELAY_MS ) {
            this.delayMs = Math.min( MAX_DELAY_MS, this.delayMs + DELAY_STEP_MS )
            this.spurtLate = 0
            this.spurtAnchor = this.contextTimeAt( this.clock.toLocal( this.spurtAt + this.delayMs ) )
        }
    }

    private onDecoded( data: AudioData ): void {
        const when = this.scheduled.get( data.timestamp )

        this.scheduled.delete( data.timestamp )

        try {
            if ( this.closed || when === undefined || when < this.context.currentTime ) {
                if ( when !== undefined && ! this.closed ) {
                    this.diag.lateFrames++
                }

                return
            }

            const buffer = this.toAudioBuffer( data )

            if ( ! buffer ) {
                return
            }

            const source = this.context.createBufferSource()

            source.buffer = buffer
            source.connect( this.output )
            source.start( when )

            this.voiceEndContextTime = Math.max( this.voiceEndContextTime, when + buffer.duration )

            if ( ! this.ducked ) {
                this.ducked = true
                this.setMusicGain( DUCK_GAIN, Math.max( this.context.currentTime, when - DUCK_ATTACK_S * 2 ), DUCK_ATTACK_S )
                this.onLive( true )
            }
        } finally {
            data.close()
        }
    }

    private recordDecodedLevel( samples: Float32Array ): void {
        let sum = 0

        for ( let i = 0; i < samples.length; i++ ) {
            sum += samples[ i ] * samples[ i ]
        }

        const rms = Math.sqrt( sum / samples.length )
        const db = rms > 0 ? 20 * Math.log10( rms ) : -120

        if ( this.diag.decodedPeakDb === null || db > this.diag.decodedPeakDb ) {
            this.diag.decodedPeakDb = Math.round( db * 10 ) / 10
        }
    }

    private toAudioBuffer( data: AudioData ): AudioBuffer | null {
        const frames = data.numberOfFrames

        if ( frames === 0 ) {
            return null
        }

        const samples = new Float32Array( frames )

        try {
            data.copyTo( samples, { planeIndex: 0, format: 'f32-planar' } )
        } catch {
            // Some decoders only copy out in their own format.
            if ( data.format === 's16' || data.format === 's16-planar' ) {
                const ints = new Int16Array( frames * ( data.format === 's16' ? data.numberOfChannels : 1 ) )

                data.copyTo( ints, { planeIndex: 0 } )

                const step = data.format === 's16' ? data.numberOfChannels : 1

                for ( let i = 0; i < frames; i++ ) {
                    samples[ i ] = ints[ i * step ] / 32768
                }
            } else {
                return null
            }
        }

        const buffer = this.context.createBuffer( 1, frames, data.sampleRate )

        buffer.copyToChannel( samples, 0 )
        this.recordDecodedLevel( samples )

        return buffer
    }

    private setMusicGain( value: number, at: number, timeConstant: number ): void {
        const param = this.musicBus.gain
        const now = this.context.currentTime

        if ( typeof param.cancelAndHoldAtTime === 'function' ) {
            param.cancelAndHoldAtTime( now )
        } else {
            param.cancelScheduledValues( now )
            param.setValueAtTime( param.value, now )
        }

        param.setTargetAtTime( value, at, timeConstant )
    }
}
