/**
 * Plays time steps from the server's frame stream (pv.h3lioviz.frames.* in
 * h3lioviz-server), which renders frames ahead of the client so a distant
 * server keeps working while earlier frames are on their way.
 *
 * Frames are buffered and shown at a steady rate from RATES. The rate starts
 * from what the server can render and what arrives, drops a step when the
 * buffer runs dry, and rises a step when the buffer stays full and the
 * server has room. A pinned rate (?fps=) turns the adapting off.
 */

export const RATES = [ 1, 2, 4, 8, 16, 32 ];
// Pick rates at most this share of the measured capacity, to leave headroom
const RATE_HEADROOM = 0.8;
// Frames to buffer before playing, and how long the buffer must stay full
// before the rate rises
const START_FRAMES = 3;
const RISE_AFTER_MS = 3000;
// The server allows at most 64 frames ahead
const MAX_WINDOW = 48;
const MIN_WINDOW = 4;
// Frames whose render times estimate the server's capacity
const WORK_SAMPLES = 8;
// Quiet time after the user stops interacting before a stream ended by the
// interaction starts again
const RESTART_QUIET_MS = 400;
// How often a frame held while the user interacts checks whether to go on
const HOLD_CHECK_MS = 50;
const JPEG_QUALITY = 90;
// How often the frame rate on screen is logged while playing
const REPORT_EVERY_MS = 2000;
const TOPIC = 'pv.h3lioviz.frames';
const PINNED_RATE_KEY = 'h3lioviz-fps';

/**
 * The rate pinned with ?fps=N, kept for the browser tab so a reload keeps it
 * (?fps=auto clears it). Read when this module loads: the app soon replaces
 * the page's query string with its own settings.
 */
export const PINNED_RATE = readPinnedRate();

function readPinnedRate(): number | undefined {
    const value = new URLSearchParams( window.location.search ).get( 'fps' );
    let stored = value;
    try {
        if ( value !== null ) {
            sessionStorage.setItem( PINNED_RATE_KEY, value );
        } else {
            stored = sessionStorage.getItem( PINNED_RATE_KEY );
        }
    } catch {
        // storage blocked: the URL's value still applies to this page
    }
    const rate = Number( stored );
    return stored !== null && Number.isFinite( rate ) && rate > 0 ? rate : undefined;
}

export interface IFrameSession {
    call: ( method: string, args: any[] ) => Promise<any>;
    subscribe: ( topic: string, callback: ( args: any[] ) => void ) => { unsubscribe: () => void };
}

export interface IFramePlayerHost {
    /** Show the frame of a time step */
    display: ( index: number, image: Blob ) => void;
    /** Playback ended by itself: the last frame was shown, or the stream failed */
    finished: () => void;
    /** Image size in pixels, [ width, height ] */
    size: () => [ number, number ];
    /** Whether the user is dragging or zooming the view */
    interacting: () => boolean;
}

interface IFrame {
    stream: number;
    index: number;
    image: Blob;
    workTime: number;
    arrived: number;
}

export class FrameStreamPlayer {
    /** undefined until a stream is tried; false once the server lacks the API */
    supported: boolean | undefined;
    rate: number;

    private _buffer: IFrame[] = [];
    private _displayedIndex: number;
    private _displayedCount = 0;
    private _fullSince: number;
    private _given = 0;
    private _lastIndex: number;
    private _minFrames = START_FRAMES;
    private _nextAt = 0;
    private _pending: IFrame[] = [];
    private _rateChosen = false;
    private _reportCount = 0;
    private _reportSince: number;
    private _restartTimer: ReturnType<typeof setTimeout>;
    private _rttMs = 200;
    private _running = false;
    private _starting = false;
    private _stream: number;
    private _streamDone = false;
    private _subscription: { unsubscribe: () => void };
    private _timer: ReturnType<typeof setTimeout>;
    private _window = MIN_WINDOW;
    private _workTimes: number[] = [];

    constructor(
        private _session: IFrameSession,
        private _host: IFramePlayerHost,
        private _pinnedRate?: number
    ) {
        this.rate = _pinnedRate ?? RATES[2];
        this._subscription = this._session.subscribe( TOPIC, ( args ) => this._receive( args[0] ) );
    }

    get active(): boolean {
        return this._running;
    }

    /** The index of the frame on screen, while playing */
    get displayedIndex(): number {
        return this._displayedIndex;
    }

    /**
     * Play the time steps after fromIndex up to lastIndex. Resolves false,
     * without playing, if the server has no frame stream.
     */
    async play( fromIndex: number, lastIndex: number ): Promise<boolean> {
        if ( this.supported === false || fromIndex >= lastIndex ) {
            return false;
        }
        this._running = true;
        this._displayedIndex = fromIndex;
        this._displayedCount = 0;
        this._lastIndex = lastIndex;
        this._rateChosen = this._pinnedRate != null;
        this._workTimes = [];
        this._reportSince = undefined;
        try {
            await this._start();
        } catch ( error ) {
            this._running = false;
            if ( String( error?.message ?? error ).includes( 'Unregistered method' ) ) {
                this.supported = false;
                return false;
            }
            throw error;
        }
        this.supported = true;
        return true;
    }

    /** Stop playing; returns the index of the frame left on screen */
    stop(): number {
        if ( !this._running ) {
            return this._displayedIndex;
        }
        this._running = false;
        this._endStream();
        clearTimeout( this._timer );
        clearTimeout( this._restartTimer );
        this._timer = undefined;
        return this._displayedIndex;
    }

    dispose(): void {
        this.stop();
        this._subscription.unsubscribe();
    }

    private async _start(): Promise<void> {
        const start = this._displayedIndex + 1;
        const [ width, height ] = this._host.size();
        this._buffer = [];
        this._pending = [];
        this._streamDone = false;
        this._stream = undefined;
        this._fullSince = undefined;
        this._minFrames = Math.min( START_FRAMES, this._lastIndex - this._displayedIndex );
        this._window = this._windowFor( this._rateChosen ? this.rate : RATES[3] );
        this._starting = true;
        const sent = performance.now();
        let reply: { stream: number };
        try {
            reply = await this._session.call( 'pv.h3lioviz.frames.start', [ {
                view: '-1',
                size: [ Math.round( width ), Math.round( height ) ],
                start,
                count: this._lastIndex - start + 1,
                window: this._window,
                quality: JPEG_QUALITY
            } ] );
        } finally {
            this._starting = false;
        }
        // The call takes one round trip, and the server renders only after it
        this._rttMs = performance.now() - sent;
        if ( !this._running ) {
            this._session.call( 'pv.h3lioviz.frames.stop', [ reply.stream ] ).catch( () => undefined );
            return;
        }
        this._stream = reply.stream;
        this._given = this._window + this._displayedCount;
        this._pending.filter( frame => frame.stream === this._stream ).forEach( frame => this._add( frame ) );
        this._pending = [];
        this._grant();
    }

    private _receive( message: any ): void {
        if ( !this._running || message == null ) {
            return;
        }
        if ( message.type === 'frame' ) {
            const frame: IFrame = {
                stream: message.stream,
                index: message.index,
                image: message.image,
                workTime: message.workTime,
                arrived: performance.now()
            };
            if ( this._starting ) {
                // The frame came before the reply that names its stream
                this._pending.push( frame );
            } else if ( frame.stream === this._stream ) {
                this._add( frame );
            }
        } else if ( message.type === 'end' && message.stream === this._stream ) {
            this._ended( message.reason, message.message, message.index );
        }
    }

    private _add( frame: IFrame ): void {
        this._buffer.push( frame );
        this._workTimes.push( frame.workTime );
        if ( this._workTimes.length > WORK_SAMPLES ) {
            this._workTimes.shift();
        }
        if ( this._timer === undefined && this._buffer.length >= this._minFrames ) {
            this._resume();
        }
    }

    private _ended( reason: string, message?: string, serverIndex?: number ): void {
        this._stream = undefined;
        if ( reason === 'done' ) {
            this._streamDone = true;
            if ( this._timer === undefined ) {
                if ( this._buffer.length > 0 ) {
                    this._resume();
                } else {
                    this._finish();
                }
            }
            return;
        }
        // The frames buffered show what the view showed before the change
        this._buffer = [];
        clearTimeout( this._timer );
        this._timer = undefined;
        if ( reason === 'changed' ) {
            // The stream rendered ahead of the screen. The server puts the
            // view back on the time shown in the client's last ack; if a
            // frame shown since was not acked yet, set the view to it
            if ( serverIndex !== this._displayedIndex ) {
                this._session.call( 'pv.time.index.set', [ this._displayedIndex ] ).catch( () => undefined );
            }
            this._restartWhenQuiet();
        } else {
            console.error( `Frame stream ended: ${reason}`, message ?? '' );
            this._finish();
        }
    }

    private _restartWhenQuiet(): void {
        clearTimeout( this._restartTimer );
        this._restartTimer = setTimeout( () => {
            if ( !this._running ) {
                return;
            }
            if ( this._host.interacting() ) {
                this._restartWhenQuiet();
                return;
            }
            this._start().catch( error => {
                console.error( 'Could not restart the frame stream', error );
                this._finish();
            });
        }, RESTART_QUIET_MS );
    }

    private _resume(): void {
        if ( !this._rateChosen ) {
            this._chooseFirstRate();
        }
        this._nextAt = performance.now();
        this._tick();
    }

    private _tick = (): void => {
        this._timer = undefined;
        if ( !this._running ) {
            return;
        }
        const now = performance.now();
        if ( this._host.interacting() ) {
            // Hold the frame on screen. Its ack reached the server before the
            // interaction did, so the server puts the view back on it
            this._nextAt = now;
            this._timer = setTimeout( this._tick, HOLD_CHECK_MS );
            return;
        }
        const frame = this._buffer.shift();
        if ( frame === undefined ) {
            if ( this._streamDone ) {
                this._finish();
            } else {
                this._stall();
            }
            return;
        }
        this._displayedIndex = frame.index;
        this._displayedCount++;
        this._host.display( frame.index, frame.image );
        if ( frame.index >= this._lastIndex ) {
            this._finish();
            return;
        }
        this._grant( true );
        this._rise( now );
        this._report( now );
        const interval = 1000 / this.rate;
        this._nextAt += interval;
        if ( this._nextAt < now - interval ) {
            // Behind by more than a frame (a busy or hidden tab): don't rush
            this._nextAt = now;
        }
        this._timer = setTimeout( this._tick, Math.max( 0, this._nextAt - now ) );
    };

    private _stall(): void {
        if ( this._pinnedRate == null ) {
            const lower = RATES.filter( rate => rate < this.rate && rate <= RATE_HEADROOM * this._capacity() );
            this._setRate( lower.length ? lower[lower.length - 1] : RATES[0], 'buffer ran dry' );
        }
        const remaining = this._lastIndex - this._displayedIndex;
        this._minFrames = Math.min( remaining, Math.max( 2, Math.ceil( this.rate / 2 ) ) );
        this._fullSince = undefined;
    }

    private _rise( now: number ): void {
        if ( this._pinnedRate != null ) {
            return;
        }
        if ( this._buffer.length < Math.max( 2, Math.ceil( this.rate ) ) ) {
            this._fullSince = undefined;
            return;
        }
        this._fullSince = this._fullSince ?? now;
        const next = RATES[ RATES.indexOf( this.rate ) + 1 ];
        if ( next !== undefined && now - this._fullSince >= RISE_AFTER_MS && RATE_HEADROOM * this._capacity() >= next ) {
            this._setRate( next, 'buffer stayed full' );
            this._fullSince = undefined;
        }
    }

    private _chooseFirstRate(): void {
        this._rateChosen = true;
        const frames = this._buffer;
        let arrivalRate = Infinity;
        if ( frames.length >= 2 ) {
            const span = frames[frames.length - 1].arrived - frames[0].arrived;
            arrivalRate = span > 0 ? ( frames.length - 1 ) * 1000 / span : Infinity;
        }
        const limit = Math.min( this._capacity(), arrivalRate );
        const fitting = RATES.filter( rate => rate <= RATE_HEADROOM * limit );
        this._setRate( fitting.length ? fitting[fitting.length - 1] : RATES[0], 'first frames' );
    }

    private _setRate( rate: number, why: string ): void {
        if ( rate !== this.rate ) {
            // eslint-disable-next-line no-console -- for developers tuning playback; not a problem worth a warning
            console.info(
                `[frames] ${this.rate} -> ${rate} fps (${why}; server capacity ` +
                `${this._capacity().toFixed( 1 )} fps, round trip ${Math.round( this._rttMs )} ms)`
            );
        }
        this.rate = rate;
        this._window = this._windowFor( rate );
        this._grant();
    }

    /** Log the frame rate on screen, counting stalls, every REPORT_EVERY_MS */
    private _report( now: number ): void {
        if ( this._reportSince === undefined ) {
            this._reportSince = now;
            this._reportCount = 0;
            return;
        }
        this._reportCount++;
        const elapsed = now - this._reportSince;
        if ( elapsed < REPORT_EVERY_MS ) {
            return;
        }
        // eslint-disable-next-line no-console -- for developers tuning playback; not a problem worth a warning
        console.info(
            `[frames] showing ${( this._reportCount * 1000 / elapsed ).toFixed( 1 )} fps ` +
            `(target ${this.rate}${this._pinnedRate != null ? ', pinned' : ''}; ${this._buffer.length} buffered; ` +
            `server capacity ${this._capacity().toFixed( 1 )} fps; round trip ${Math.round( this._rttMs )} ms)`
        );
        this._reportSince = now;
        this._reportCount = 0;
    }

    /** Frames per second the server renders, from recent render times */
    private _capacity(): number {
        if ( this._workTimes.length === 0 ) {
            return Infinity;
        }
        const sorted = [ ...this._workTimes ].sort( ( a, b ) => a - b );
        const median = sorted[ Math.floor( sorted.length / 2 ) ];
        return median > 0 ? 1000 / median : Infinity;
    }

    /** Frames allowed ahead: enough to cover a round trip, plus a second of play */
    private _windowFor( rate: number ): number {
        const frames = Math.ceil( this._rttMs / 1000 * rate ) + Math.ceil( rate ) + 2;
        return Math.min( MAX_WINDOW, Math.max( MIN_WINDOW, frames ) );
    }

    /**
     * Let the server send up to window frames beyond those shown. With
     * shown, ack even without new credits, to tell the server which time
     * step is on screen.
     */
    private _grant( shown = false ): void {
        if ( this._stream === undefined ) {
            return;
        }
        const more = Math.max( 0, this._window + this._displayedCount - this._given );
        if ( more > 0 || shown ) {
            this._given += more;
            this._session.call( 'pv.h3lioviz.frames.ack', [ this._stream, more, this._displayedIndex ] ).catch( () => undefined );
        }
    }

    private _endStream(): void {
        if ( this._stream !== undefined ) {
            this._session.call( 'pv.h3lioviz.frames.stop', [ this._stream ] ).catch( () => undefined );
            this._stream = undefined;
        }
        this._buffer = [];
        this._pending = [];
    }

    private _finish(): void {
        this.stop();
        this._host.finished();
    }
}
