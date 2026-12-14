/**
 * Wire protocol shared by the relay Worker, the browser client and (by
 * convention, see PROTOCOL.md) the FPP plugin.
 *
 * All timestamps are milliseconds on the RELAY clock. Each peer estimates its
 * own offset to the relay with ping/pong, so no peer depends on its wall clock
 * being correct.
 *
 * @since  [NEXT_VERSION]
 */
export const PROTOCOL_VERSION = 1

/**
 * Playback state reported by FPP.
 *
 * @since  [NEXT_VERSION]
 */
export type PlaybackState = 'playing' | 'stopped'

/**
 * One position sample: `pos` seconds into `file` was leaving FPP's audio
 * output at relay time `at`.
 *
 * @since  [NEXT_VERSION]
 */
export interface MediaSample {
    file: string
    pos: number
    at: number
}

/**
 * A media file the relay can serve, with a version string that changes when
 * the file on FPP changes.
 *
 * @since  [NEXT_VERSION]
 */
export interface MediaRef {
    file: string
    version: string | null
}

/**
 * Everything a listener needs to start or resume playback.
 *
 * @since  [NEXT_VERSION]
 */
export interface ShowState {
    source: 'online' | 'offline'
    state: PlaybackState
    current: MediaRef | null
    playlist: {
        name: string
        items: MediaRef[]
    } | null
    sample: MediaSample | null
}

/**
 * Clock ping. `t0` is the sender's own clock and is echoed back unchanged.
 *
 * @since  [NEXT_VERSION]
 */
export interface PingMessage {
    type: 'ping'
    id: number
    t0: number
}

/**
 * Messages sent by the FPP plugin to the relay.
 *
 * @since  [NEXT_VERSION]
 */
export type PluginMessage =
    | PingMessage
    | { type: 'media', state: PlaybackState, file: string, pos: number, at: number }
    | { type: 'playlist', name: string, items: string[] }
    | { type: 'hb' }

/**
 * Messages sent by a listener to the relay.
 *
 * @since  [NEXT_VERSION]
 */
export type ListenerMessage = PingMessage

/**
 * Messages sent by the relay to the plugin and to listeners.
 *
 * `hello` and `show` carry the full state; `sample` is the frequent position
 * update and only goes to listeners. Live microphone audio is not JSON: it
 * arrives as binary messages, see `VoicePacket`.
 *
 * @since  [NEXT_VERSION]
 */
export type RelayMessage =
    | { type: 'pong', id: number, t0: number, ts: number }
    | { type: 'hello', protocol: number, show: ShowState }
    | { type: 'show', show: ShowState }
    | { type: 'sample', sample: MediaSample }

/**
 * Live microphone audio, sent by the plugin and forwarded unchanged to
 * listeners as a binary WebSocket message. See PROTOCOL.md for the layout.
 *
 * `at` is the relay time at which the first frame was captured; frame `i`
 * starts `i * frameMs` later. Frames are Opus packets, 48 kHz mono.
 *
 * @since  [NEXT_VERSION]
 */
export interface VoicePacket {
    flags: number
    seq: number
    at: number
    frameMs: number
    frames: Uint8Array[]
}

/**
 * First byte of every voice packet (`V`).
 *
 * @since  [NEXT_VERSION]
 */
export const VOICE_MAGIC = 0x56

/**
 * Voice packet layout version.
 *
 * @since  [NEXT_VERSION]
 */
export const VOICE_VERSION = 1

/**
 * Voice packet flag: the first packet of a talk spurt.
 *
 * @since  [NEXT_VERSION]
 */
export const VOICE_FLAG_START = 1

/**
 * Voice packet flag: the last packet of a talk spurt (may carry no frames).
 *
 * @since  [NEXT_VERSION]
 */
export const VOICE_FLAG_END = 2

const VOICE_HEADER_BYTES = 20
const VOICE_MAX_FRAMES = 50
const VOICE_MAX_FRAME_BYTES = 1275

/**
 * Pack a voice packet into its binary wire form.
 *
 * @since  [NEXT_VERSION]
 *
 * @param  {VoicePacket}  packet  Packet to pack.
 * @return {Uint8Array}
 */
export function encodeVoicePacket( packet: VoicePacket ): Uint8Array {
    const size = packet.frames.reduce( ( total, frame ) => total + 2 + frame.byteLength, VOICE_HEADER_BYTES )
    const bytes = new Uint8Array( size )
    const view = new DataView( bytes.buffer )

    view.setUint8( 0, VOICE_MAGIC )
    view.setUint8( 1, VOICE_VERSION )
    view.setUint8( 2, packet.flags )
    view.setUint8( 3, packet.frames.length )
    view.setUint32( 4, packet.seq >>> 0, true )
    view.setFloat64( 8, packet.at, true )
    view.setUint16( 16, packet.frameMs, true )
    view.setUint16( 18, 0, true )

    let offset = VOICE_HEADER_BYTES

    for ( const frame of packet.frames ) {
        view.setUint16( offset, frame.byteLength, true )
        bytes.set( frame, offset + 2 )
        offset += 2 + frame.byteLength
    }

    return bytes
}

/**
 * Read a binary voice packet. Returns null for anything malformed, so the
 * relay can drop it and a listener can ignore it.
 *
 * @since  [NEXT_VERSION]
 *
 * @param  {ArrayBuffer|Uint8Array}  data  Binary message.
 * @return {VoicePacket|null}
 */
export function decodeVoicePacket( data: ArrayBuffer | Uint8Array ): VoicePacket | null {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array( data )

    if ( bytes.byteLength < VOICE_HEADER_BYTES ) {
        return null
    }

    const view = new DataView( bytes.buffer, bytes.byteOffset, bytes.byteLength )

    if ( view.getUint8( 0 ) !== VOICE_MAGIC || view.getUint8( 1 ) !== VOICE_VERSION ) {
        return null
    }

    const count = view.getUint8( 3 )
    const at = view.getFloat64( 8, true )
    const frameMs = view.getUint16( 16, true )

    if ( count > VOICE_MAX_FRAMES || ! Number.isFinite( at ) || frameMs < 2 || frameMs > 120 ) {
        return null
    }

    const frames: Uint8Array[] = []
    let offset = VOICE_HEADER_BYTES

    for ( let i = 0; i < count; i++ ) {
        if ( offset + 2 > bytes.byteLength ) {
            return null
        }

        const length = view.getUint16( offset, true )

        if ( length === 0 || length > VOICE_MAX_FRAME_BYTES || offset + 2 + length > bytes.byteLength ) {
            return null
        }

        frames.push( bytes.subarray( offset + 2, offset + 2 + length ) )
        offset += 2 + length
    }

    if ( offset !== bytes.byteLength ) {
        return null
    }

    return {
        flags: view.getUint8( 2 ),
        seq: view.getUint32( 4, true ),
        at,
        frameMs,
        frames,
    }
}

/**
 * Build the public URL path for a media file.
 *
 * @since  [NEXT_VERSION]
 *
 * @param  {MediaRef}  ref  Media reference.
 * @return {string}         Path relative to the relay origin.
 */
export function mediaPath( ref: MediaRef ): string {
    const path = `/media/${ encodeURIComponent( ref.file ) }`

    return ref.version ? `${ path }?v=${ encodeURIComponent( ref.version ) }` : path
}
