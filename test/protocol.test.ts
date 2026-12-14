import { describe, expect, it } from 'vitest'

import {
    VOICE_FLAG_END,
    VOICE_FLAG_START,
    decodeVoicePacket,
    encodeVoicePacket,
    mediaPath,
} from '../src/shared/protocol'

describe( 'mediaPath', () => {
    it( 'encodes the file name and version', () => {
        expect( mediaPath( { file: 'Jingle Bells #2.mp3', version: '123-10/01/26  07:47 PM' } ) )
            .toBe( '/media/Jingle%20Bells%20%232.mp3?v=123-10%2F01%2F26%20%2007%3A47%20PM' )
    } )

    it( 'omits the version when unknown', () => {
        expect( mediaPath( { file: 'a.mp3', version: null } ) ).toBe( '/media/a.mp3' )
    } )
} )

describe( 'voice packets', () => {
    const packet = {
        flags: VOICE_FLAG_START,
        seq: 42,
        at: 1790949083494.25,
        frameMs: 20,
        frames: [ new Uint8Array( [ 1, 2, 3 ] ), new Uint8Array( [ 4, 5 ] ) ],
    }

    it( 'round-trips through the binary form', () => {
        const decoded = decodeVoicePacket( encodeVoicePacket( packet ) )

        expect( decoded ).not.toBeNull()
        expect( decoded?.flags ).toBe( VOICE_FLAG_START )
        expect( decoded?.seq ).toBe( 42 )
        expect( decoded?.at ).toBe( 1790949083494.25 )
        expect( decoded?.frameMs ).toBe( 20 )
        expect( decoded?.frames.map( ( frame ) => Array.from( frame ) ) ).toEqual( [ [ 1, 2, 3 ], [ 4, 5 ] ] )
    } )

    it( 'accepts an end packet with no frames', () => {
        const decoded = decodeVoicePacket( encodeVoicePacket( { ...packet, flags: VOICE_FLAG_END, frames: [] } ) )

        expect( decoded?.flags ).toBe( VOICE_FLAG_END )
        expect( decoded?.frames ).toEqual( [] )
    } )

    it( 'matches the layout the plugin writes', () => {
        // Bytes produced by listen_sync_daemon.py pack_voice_packet() for the
        // same packet.
        const fromPython = Uint8Array.from( [
            0x56, 0x01, 0x01, 0x02, 0x2a, 0x00, 0x00, 0x00,
            ...new Uint8Array( new Float64Array( [ 1790949083494.25 ] ).buffer ),
            0x14, 0x00, 0x00, 0x00,
            0x03, 0x00, 1, 2, 3,
            0x02, 0x00, 4, 5,
        ] )

        expect( Array.from( encodeVoicePacket( packet ) ) ).toEqual( Array.from( fromPython ) )
    } )

    it( 'rejects malformed packets', () => {
        const good = encodeVoicePacket( packet )
        const badMagic = good.slice()
        const truncated = good.slice( 0, good.byteLength - 1 )
        const trailing = new Uint8Array( good.byteLength + 1 )

        badMagic[ 0 ] = 0
        trailing.set( good )

        expect( decodeVoicePacket( badMagic ) ).toBeNull()
        expect( decodeVoicePacket( truncated ) ).toBeNull()
        expect( decodeVoicePacket( trailing ) ).toBeNull()
        expect( decodeVoicePacket( new Uint8Array( 4 ) ) ).toBeNull()
    } )
} )
