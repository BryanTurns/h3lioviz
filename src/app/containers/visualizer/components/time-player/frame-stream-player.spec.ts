import { FrameStreamPlayer, IFramePlayerHost, IFrameSession } from './frame-stream-player';

class FakeSession implements IFrameSession {
    calls: [ string, any[] ][] = [];
    callback: ( args: any[] ) => void;
    nextStream = 1;
    unregistered = false;

    call( method: string, args: any[] ): Promise<any> {
        this.calls.push([ method, args ]);
        if ( method === 'pv.h3lioviz.frames.start' ) {
            if ( this.unregistered ) {
                return Promise.reject( Object.assign( new Error( 'Unregistered method called' ), { code: -32601, data: method } ) );
            }
            return Promise.resolve({ stream: this.nextStream++ });
        }
        return Promise.resolve( undefined );
    }

    subscribe( topic: string, callback: ( args: any[] ) => void ) {
        this.callback = callback;
        return { unsubscribe: () => this.callback = undefined };
    }

    frame( stream: number, index: number, workTime = 200 ) {
        this.callback([ { type: 'frame', stream, index, image: new Blob(), workTime } ]);
    }

    end( stream: number, reason: string, index?: number ) {
        this.callback([ { type: 'end', stream, reason, index } ]);
    }

    called( method: string ): any[][] {
        return this.calls.filter( ([ name ]) => name === method ).map( ([ , args ]) => args );
    }
}

describe('FrameStreamPlayer', () => {
    let session: FakeSession;
    let host: IFramePlayerHost;
    let shown: number[];
    let finished: number;
    let interacting: boolean;
    let now: number;

    const advance = ( ms: number ) => {
        now += ms;
        jasmine.clock().tick( ms );
    };

    beforeEach(() => {
        jasmine.clock().install();
        now = 1000;
        spyOn( performance, 'now' ).and.callFake( () => now );
        session = new FakeSession();
        shown = [];
        finished = 0;
        interacting = false;
        host = {
            display: ( index ) => shown.push( index ),
            finished: () => finished++,
            size: () => [ 800.4, 600 ],
            interacting: () => interacting
        };
    });

    afterEach(() => {
        jasmine.clock().uninstall();
    });

    it('falls back when the server has no frame stream', async() => {
        session.unregistered = true;
        const player = new FrameStreamPlayer( session, host );
        expect( await player.play( 0, 10 ) ).toBe( false );
        expect( await player.play( 0, 10 ) ).toBe( false );
        expect( session.called( 'pv.h3lioviz.frames.start' ).length ).toBe( 1 );
    });

    it('asks for the steps after the shown one, at the view size', async() => {
        const player = new FrameStreamPlayer( session, host );
        expect( await player.play( 3, 10 ) ).toBe( true );
        const [ options ] = session.called( 'pv.h3lioviz.frames.start' )[0];
        expect( options.start ).toBe( 4 );
        expect( options.size ).toEqual([ 800, 600 ]);
    });

    it('starts at the highest rate the server keeps up with and shows frames in order', async() => {
        const player = new FrameStreamPlayer( session, host );
        await player.play( 0, 5 );
        // 100 ms renders: capacity 10 fps, 80% of it fits 8 fps
        [ 1, 2, 3 ].forEach( index => session.frame( 1, index, 100 ) );
        expect( player.rate ).toBe( 8 );
        expect( shown ).toEqual([ 1 ]);
        session.frame( 1, 4, 100 );
        session.frame( 1, 5, 100 );
        advance( 125 );
        expect( shown ).toEqual([ 1, 2 ]);
        advance( 125 * 3 );
        expect( shown ).toEqual([ 1, 2, 3, 4, 5 ]);
        expect( finished ).toBe( 1 );
    });

    it('limits the first rate by how fast frames arrive', async() => {
        const player = new FrameStreamPlayer( session, host );
        await player.play( 0, 20 );
        // the server renders fast, but frames arrive 0.4 s apart
        session.frame( 1, 1, 10 );
        now += 400;
        session.frame( 1, 2, 10 );
        now += 400;
        session.frame( 1, 3, 10 );
        expect( player.rate ).toBe( 2 );
    });

    it('acks frames as they are shown, keeping its window', async() => {
        const player = new FrameStreamPlayer( session, host );
        await player.play( 0, 30 );
        for ( let index = 1; index <= 3; index++ ) {
            session.frame( 1, index, 100 );
        }
        advance( 125 );
        advance( 125 );
        const acked = session.called( 'pv.h3lioviz.frames.ack' ).reduce( ( sum, [ , count ] ) => sum + count, 0 );
        expect( shown.length ).toBe( 3 );
        // at 8 fps with no round trip, 10 frames may be ahead of the one shown
        const [ options ] = session.called( 'pv.h3lioviz.frames.start' )[0];
        expect( options.window + acked - shown.length ).toBe( 10 );
        // every frame shown is acked with its index
        const acks = session.called( 'pv.h3lioviz.frames.ack' );
        expect( acks.length ).toBe( 3 );
        expect( acks.map( ([ , , index ]) => index ) ).toEqual([ 1, 2, 3 ]);
    });

    it('drops the rate and rebuffers when the buffer runs dry', async() => {
        const player = new FrameStreamPlayer( session, host );
        await player.play( 0, 40 );
        [ 1, 2, 3 ].forEach( index => session.frame( 1, index, 100 ) );
        expect( player.rate ).toBe( 8 );
        advance( 125 * 3 );
        // the fourth frame is late: a stall
        expect( shown ).toEqual([ 1, 2, 3 ]);
        expect( player.rate ).toBe( 4 );
        session.frame( 1, 4, 100 );
        advance( 250 );
        expect( shown ).toEqual([ 1, 2, 3 ]);
        session.frame( 1, 5, 100 );
        expect( shown ).toEqual([ 1, 2, 3, 4 ]);
    });

    it('raises the rate when the buffer stays full and the server has room', async() => {
        const player = new FrameStreamPlayer( session, host );
        await player.play( 0, 60 );
        // 30 ms renders: capacity 33 fps; arrivals 0.25 s apart fit 2 fps
        let index = 1;
        session.frame( 1, index++, 30 );
        now += 250;
        session.frame( 1, index++, 30 );
        now += 250;
        session.frame( 1, index++, 30 );
        expect( player.rate ).toBe( 2 );
        // keep the buffer well stocked for over three seconds
        for ( let step = 0; step < 10; step++ ) {
            session.frame( 1, index++, 30 );
            session.frame( 1, index++, 30 );
            advance( 500 );
        }
        expect( player.rate ).toBeGreaterThan( 2 );
    });

    it('restarts from the shown frame after a change, once the user stops interacting', async() => {
        const player = new FrameStreamPlayer( session, host );
        await player.play( 0, 40 );
        [ 1, 2, 3 ].forEach( index => session.frame( 1, index ) );
        expect( shown ).toEqual([ 1 ]);
        interacting = true;
        session.end( 1, 'changed' );
        // the view goes back to the time on screen, and buffered frames are dropped
        expect( session.called( 'pv.time.index.set' ) ).toEqual([ [ 1 ] ]);
        advance( 2000 );
        expect( shown ).toEqual([ 1 ]);
        expect( session.called( 'pv.h3lioviz.frames.start' ).length ).toBe( 1 );
        interacting = false;
        advance( 400 );
        await Promise.resolve();
        const starts = session.called( 'pv.h3lioviz.frames.start' );
        expect( starts.length ).toBe( 2 );
        expect( starts[1][0].start ).toBe( 2 );
        // frames of the old stream are ignored
        session.frame( 1, 2 );
        [ 2, 3, 4 ].forEach( index => session.frame( 2, index ) );
        expect( shown ).toEqual([ 1, 2 ]);
    });

    it('holds the frame on screen while the user interacts', async() => {
        const player = new FrameStreamPlayer( session, host );
        await player.play( 0, 40 );
        [ 1, 2, 3, 4 ].forEach( index => session.frame( 1, index ) );
        expect( shown ).toEqual([ 1 ]);
        interacting = true;
        advance( 1000 );
        expect( shown ).toEqual([ 1 ]);
        interacting = false;
        advance( 100 );
        expect( shown ).toEqual([ 1, 2 ]);
    });

    it('leaves the time to the server when it went back to the frame on screen', async() => {
        const player = new FrameStreamPlayer( session, host );
        await player.play( 0, 40 );
        [ 1, 2, 3 ].forEach( index => session.frame( 1, index ) );
        session.end( 1, 'changed', 1 );
        expect( session.called( 'pv.time.index.set' ) ).toEqual([]);
        advance( 400 );
        await Promise.resolve();
        expect( session.called( 'pv.h3lioviz.frames.start' ).length ).toBe( 2 );
    });

    it('stops the stream', async() => {
        const player = new FrameStreamPlayer( session, host );
        await player.play( 5, 40 );
        [ 6, 7, 8 ].forEach( index => session.frame( 1, index ) );
        advance( 250 );
        player.stop();
        expect( session.called( 'pv.h3lioviz.frames.stop' ) ).toEqual([ [ 1 ] ]);
        advance( 1000 );
        expect( shown ).toEqual([ 6, 7 ]);
        expect( finished ).toBe( 0 );
    });

    it('finishes when the stream fails', async() => {
        spyOn( console, 'error' );
        const player = new FrameStreamPlayer( session, host );
        await player.play( 0, 40 );
        session.end( 1, 'error' );
        expect( finished ).toBe( 1 );
    });

    it('keeps playing when an earlier start is answered late', async() => {
        const replies: ( ( reply: { stream: number } ) => void )[] = [];
        spyOn( session, 'call' ).and.callFake( ( method, args ) => {
            session.calls.push([ method, args ]);
            return method === 'pv.h3lioviz.frames.start' ?
                new Promise( resolve => replies.push( resolve ) ) : Promise.resolve( undefined );
        });
        const player = new FrameStreamPlayer( session, host );
        const first = player.play( 0, 40 );
        player.stop();
        const second = player.play( 0, 40 );
        replies[0]({ stream: 1 });
        await first;
        session.end( 1, 'replaced' );
        expect( finished ).toBe( 0 );
        // frames can come before the reply that names their stream
        session.frame( 2, 1 );
        replies[1]({ stream: 2 });
        await second;
        [ 2, 3 ].forEach( index => session.frame( 2, index ) );
        expect( shown ).toEqual([ 1 ]);
    });

    it('drops the last buffered frames when the user interacts after the stream is done', async() => {
        const player = new FrameStreamPlayer( session, host );
        await player.play( 0, 4 );
        [ 1, 2, 3, 4 ].forEach( index => session.frame( 1, index ) );
        session.end( 1, 'done' );
        interacting = true;
        advance( 1000 );
        expect( session.called( 'pv.time.index.set' ) ).toEqual([ [ 1 ] ]);
        interacting = false;
        advance( 400 );
        await Promise.resolve();
        expect( shown ).toEqual([ 1 ]);
        expect( session.called( 'pv.h3lioviz.frames.start' )[1][0].start ).toBe( 2 );
    });
});
