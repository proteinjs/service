import { Method } from '@proteinjs/reflection';
import { Serializer } from '@proteinjs/serializer';
import { Debouncer } from '@proteinjs/util';
import { isVoidReturnType } from './isVoidReturnType';
import { ServiceTransportError } from './ServiceTransportError';
import { Logger } from '@proteinjs/logger';

/** See {@link ServiceClient.setDefaultHeadersProvider}. */
export type ServiceRequestHeadersProvider = () => { [headerName: string]: string };

/** The transport options a {@link ServiceRequestInitProvider} may set per request. */
export type ServiceRequestInit = {
  /**
   * Ask the browser to keep the request alive past the page's teardown (`fetch`'s
   * `keepalive`): a request dispatched while the page is hiding or unloading still reaches
   * the server. Browsers cap the bytes in flight under keepalive (64 KiB in Chromium), so the
   * client honours the ask only while the body and its own keepalive bytes already in flight
   * fit the budget ({@link KEEPALIVE_BUDGET_BYTES}); a request over it goes as an ordinary
   * request. Either way a request is sent ONCE — a keepalive request the transport rejects is
   * never re-sent (see {@link ServiceClient.send}).
   */
  keepalive?: boolean;
};

/** See {@link ServiceClient.setRequestInitProvider}. */
export type ServiceRequestInitProvider = (request: {
  /** The service path the request is for (`/service/<package>/<Service>/<method>`). */
  servicePath: string;
  /** The serialized request body's length in bytes. */
  bodyBytes: number;
}) => ServiceRequestInit;

/**
 * How the client may retry a method — the declarer's assertion at the service factory, never
 * inferred from a method's name. Whatever the declaration, the client redelivers ONLY a delivery
 * whose answer was not read: the transport rejected the request, a watchdog abandoned it (first
 * contact, or the body after the headers — {@link RESPONSE_BODY_TIMEOUT_MS}), the connection died
 * under the body, or a proxy answered in the server's place (a 502 / 503 / 504 with no server
 * answer in it). A server's answer of any status, read in full, is never redelivered — the server
 * decided, and a transient fault there is the server's own to retry.
 *
 * - `'read'`: the method reads and answers; a second delivery returns the same truth. Each delivery
 *   is bounded by the first-contact watchdog ({@link READ_CONTACT_TIMEOUT_MS}); a delivery that
 *   produced no response is redelivered as a fresh request under the jittered exponential series
 *   ({@link REDELIVERY_BASE_MS}, {@link REDELIVERY_CAP_MS}) inside the budget
 *   ({@link REDELIVERY_BUDGET}) and the total bound ({@link REDELIVERY_TOTAL_BOUND_MS}); after the
 *   last, the call rejects with a {@link ServiceTransportError} carrying `attempts` and the last cause.
 * - `{ idempotent: true }`: the method writes, and a redelivery must not apply it twice — so the
 *   client mints one idempotency key per call and sends it on every delivery of that call
 *   ({@link IDEMPOTENCY_KEY_HEADER}); the server runs the method once per key and answers a replay
 *   with the recorded result (see `IdempotencyLedger`). Delivered under the same series, budget,
 *   total bound and body bound as a read, but with NO first-contact watchdog by default: a
 *   transport rejection redelivers, while a request still waiting for its headers waits — the
 *   server does not cancel a method a client abandons, so abandoning a write that honestly takes
 *   long would replay it CONCURRENTLY with the run still going. A method whose run time is known
 *   opts in with `contactTimeoutMs` (set from a measured upper bound of the method's own run, not a
 *   guess), and a delivery with no headers inside it is abandoned and redelivered under the key.
 *   The ledger's scope is the server's: in-process by default, so a deployment of several server
 *   processes registers a shared ledger (see `ServiceExecutor.setIdempotencyLedger`) before
 *   declaring a method idempotent — a multi-process server with the in-process ledger refuses a
 *   keyed call (see `MULTI_PROCESS_ENV`).
 * - `{ redeliver: true }`: the declarer asserts that a second delivery does no harm, and nothing
 *   more. A delivery whose answer was not read is sent again under the same series, budget and total
 *   bound as a read. What the word does NOT carry: no key, so the server keeps no record of the
 *   call and runs every delivery that reaches it; no first-contact watchdog, so a request still
 *   waiting for its headers waits, unless the method names its own `contactTimeoutMs` (set from a
 *   measured upper bound of the method's own run, not a guess); and no {@link DECLARED_READ_HEADER},
 *   so the server never joins a delivery to an identical one already running. What it carries beside
 *   sending again, as every delivery that may be sent again does: the body's bound
 *   ({@link RESPONSE_BODY_TIMEOUT_MS}) once the headers have arrived, and a proxy's 502 / 503 / 504
 *   read as an answer never read. Choose it over `'read'` for a method that can be slow at its worst,
 *   or that is asked because something changed (a joined delivery would be handed a run that began
 *   before the change), or that writes once in a way a second delivery cannot repeat. A declaration
 *   that also says `idempotent: true` is delivered keyed.
 * - a number: the earlier grammar — the delivery is retried that many times after ANY failure, a
 *   server's verdict included, one second apart. Kept only for the methods already declared with
 *   it; a method whose redelivery is safe declares `'read'`, `{ idempotent: true }` or
 *   `{ redeliver: true }` instead, and the numeric arm is removed once no declaration uses it.
 *
 * Undeclared (the default): one delivery, no bound of the method's own, no redelivery. A method that
 * may be doing long work on the server before it answers, or applying a change a second delivery
 * would apply again, stays undeclared. A declared method is never debounced (the factory refuses the
 * pair: see {@link ServiceClient.refuseDebouncedDeclaration}).
 *
 * Beside every declaration stands the one bound that is not a method's own: the limit an application
 * may set for every call ({@link ServiceClient.setCallTimeoutMs}). Where one is set, a call of any
 * method, declared or not, ends at it — unless the method declared at the factory that it runs long
 * (see `ServiceLongRunningConfig`). With none set, the declarations above are the whole of it.
 */
export type ServiceMethodRetry =
  | 'read'
  | { idempotent: true; contactTimeoutMs?: number }
  | { redeliver: true; contactTimeoutMs?: number }
  | number;

/**
 * The first-contact bound for a declared method: when no response headers have arrived inside it,
 * the request is abandoned (its signal aborted, so the browser drops the stalled transfer and the
 * redelivery is a fresh request) and the delivery counts as having produced no response.
 *
 * Why 15 s: a read answers in one round trip — the server runs its query and replies, hundreds of
 * milliseconds end to end on a healthy path, and a serving path's own latency alerting fires well
 * under this (a consuming application alerts at a p95 of 2 s). A request with no headers after 15 s
 * is not waiting on a slow server; it is sitting in a client-side connection that has stopped
 * carrying bytes — a phone's pooled connection was observed holding a read for three minutes before
 * the browser gave up on it, the surface behind the read blank the whole time. 15 s is also the
 * first-contact bound a consuming application's streaming send already uses, so a client keeps one
 * first-contact clock. Declared methods only: abandoning a method that may legitimately answer after
 * long work would report an unconfirmed delivery for work the server was doing.
 */
export const READ_CONTACT_TIMEOUT_MS = 15_000;

/**
 * The body's bound, for a redeliverable delivery (a declared read; a keyed write; a method declared
 * `{ redeliver: true }`): once the response
 * headers have arrived, the body must finish arriving inside it, or the request is abandoned (the
 * same signal aborted — the browser drops the read) and the delivery counts as a lost answer
 * ({@link ServiceTransportError.answerLost}: `reachedServer: true, answered: false`), redelivered
 * under the series — a read is pure; a keyed write replays under its key; a method declared
 * `{ redeliver: true }` runs again, which its declarer asserted does no harm. The server composes a
 * service answer in full before it sends the headers, so the body is one document following them at
 * once; a body still arriving 30 s after its headers is sitting in a connection that stopped
 * carrying bytes, not waiting on the server. 30 s rather than the first-contact 15 s: a large answer
 * on the slowest link a page is used on (a few hundred kbit/s) is a few megabytes in 30 s — more
 * than any one service answer — so an honest slow download is never abandoned. Declared methods
 * only, like the first-contact bound: an undeclared method's body is never held to this clock, and
 * with no limit set for the application's calls its request carries no signal and reads its body as
 * it always did — every retry behaviour is a method's own opt-in. The one bound that is not a
 * method's own is the limit an application sets for a whole call
 * ({@link ServiceClient.setCallTimeoutMs}), which runs over the body of every call it clocks.
 */
export const RESPONSE_BODY_TIMEOUT_MS = 30_000;

/**
 * The redeliveries after the first delivery — four deliveries at most. The series below needs
 * three pauses (1 s, 2 s, 4 s) to be a series at all, and together they span the few seconds a
 * phone's network handoff takes — the failure a blind redelivery can ride out. Past four, more
 * blind tries are the person's call (a retry they ask for), not the client's.
 */
export const REDELIVERY_BUDGET = 3;

/**
 * The pause before the n-th redelivery (n from 0) is drawn uniformly from
 * [0, min({@link REDELIVERY_CAP_MS}, {@link REDELIVERY_BASE_MS} × 2^n)] — full jitter: the
 * exponential growth so a server coming back is not met by every waiting client at once, the random
 * draw so clients that failed together do not retry together. The base is 1 s: a redelivery is blind
 * (there is no evidence to consult before trying again) and a surface is empty meanwhile, so the
 * first pause is short.
 */
export const REDELIVERY_BASE_MS = 1_000;

/**
 * No pause is longer than 4 s: an empty surface past that reads as broken, and under the
 * per-delivery watchdog a longer pause only spends the total bound waiting instead of trying.
 */
export const REDELIVERY_CAP_MS = 4_000;

/**
 * A redelivery leaves only while less than this has passed since the first delivery left (its own
 * pause counted — checked before the pause and again after it, since a page suspended under the
 * pause resumes with the clock minutes on). Three stalled deliveries at the watchdog's 15 s fit inside it — the one case that
 * takes long: the first fresh request after a stall usually lands (the stall was one dead
 * connection), a second stall says the link itself is down, and a third 15-s wait is the last a
 * person reads as "it tried" rather than "it hung". The longest a call can take is the bound plus
 * one watchdog — a redelivery that left just inside the bound and stalled: under a minute on the
 * first-contact clock, a little over it when the body's bound ({@link RESPONSE_BODY_TIMEOUT_MS})
 * is the one that fires. Every delivery whose answer was not read within the budget and the bound
 * rejects with the typed error.
 */
export const REDELIVERY_TOTAL_BOUND_MS = 45_000;

/** The request header carrying a method's idempotency key — one key per call, the same on every delivery. */
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

/**
 * The request header a delivery of a method declared `'read'` carries (`true`): the server joins
 * identical reads from one caller that arrive while one is running — a redelivery of a read still
 * running on the process it reaches takes that run instead of starting another (see the server's
 * `InProcessReadCoalescer`). Declared reads only: a write never carries it, so a write never joins.
 */
export const DECLARED_READ_HEADER = 'Service-Declared-Read';

/**
 * The request header a delivery of a call under the application's limit carries
 * ({@link ServiceClient.setCallTimeoutMs}): its value is the limit's milliseconds, as text. A call
 * under no limit carries none, and neither does a call of a method that declared that it runs long:
 * neither is clocked. The server reads it to say, in its own log, when a clocked run is still going
 * at half its caller's limit (see the executor's `CALL_TIMEOUT_MARK_MESSAGE`).
 */
export const CALL_TIMEOUT_HEADER = 'Service-Call-Timeout-Ms';

/**
 * The largest limit a call can be clocked at: the largest delay a platform timer holds, about 24.8
 * days. A browser keeps a timer's delay as a signed 32-bit integer, so a larger delay overflows and
 * its timer fires at once or at a wrong time, and Node sets a larger delay to 1 ms (MDN,
 * `setTimeout`, "Maximum delay value"; the Node.js documentation, Timers, `setTimeout`). So the
 * setter refuses a larger limit ({@link ServiceClient.setCallTimeoutMs}), and the server takes none
 * from {@link CALL_TIMEOUT_HEADER}.
 */
export const MAX_CALL_TIMEOUT_MS = 2_147_483_647;

/**
 * The media type of a service answer written as the serialized return itself — the serializer's
 * text as the whole response body. The client names it in every request's `Accept`, and a server
 * that knows the form answers in it; a server built before the form answers as it always did, an
 * object wrapping the string (`{ serializedReturn }`) under `application/json`, which the client
 * still reads. Either side may be the older one for a release: the form is negotiated per request.
 */
export const SERIALIZED_RETURN_MEDIA_TYPE = 'application/vnd.proteinjs.serialized+json';

/**
 * The response header carrying the server's id for the request — the id its own log lines carry
 * (the Started/Finished pair, the method's Calling/Returning lines). The client reads it off the
 * headers it received, so a redelivery after the body's bound names the server-side request whose
 * answer was lost, and the two sides' lines join on one id.
 */
export const REQUEST_ID_HEADER = 'X-Request-Id';

/**
 * The bytes a page may have in flight under `keepalive` at once — the browser's own cap (64 KiB
 * in Chromium, counted across the page). The client counts its own keepalive request bodies
 * against it and sets `keepalive` on a request only while the body and the bytes already in
 * flight fit; a request over the budget goes as an ordinary request instead. A request the
 * browser refused at the cap used to be re-sent without keepalive, but the refusal and a
 * connection dying under the request throw the same TypeError, so the re-send was a second
 * delivery of a request the server may already have handled — it is gone, and the budget is
 * counted here, before the request leaves.
 */
export const KEEPALIVE_BUDGET_BYTES = 64 * 1024;

/**
 * The request-init provider slot lives on the global object, not in module scope: per-package
 * installs can put several live copies of this module in one page (a package's nested
 * node_modules hosts its own), and a page-lifecycle owner setting the slot on one copy while
 * the db layer's service clients dispatch through another would be a silent no-op. One slot,
 * one page — the same anchoring reflection's SourceRepository uses.
 */
const REQUEST_INIT_PROVIDER_GLOBAL_KEY = '__proteinjs_service_requestInitProvider';

/** The keepalive bytes in flight, on the same global slot and for the same reason: the browser's cap is the page's, not a module copy's. */
const KEEPALIVE_IN_FLIGHT_GLOBAL_KEY = '__proteinjs_service_keepaliveBytesInFlight';

/**
 * The limit every call ends at ({@link ServiceClient.setCallTimeoutMs}), on the same global slot and
 * for the same reason: the application sets it once for the page, and a call made through any copy
 * of this module ends at it.
 */
const CALL_TIMEOUT_GLOBAL_KEY = '__proteinjs_service_callTimeoutMs';

/**
 * The statuses a proxy in front of the server answers with when no server answered — a load
 * balancer's "bad gateway", "unavailable", "gateway timeout". One of these WITHOUT the router's
 * body (`{ error: <message> }`) came from the proxy, not from a server process: for a redeliverable
 * method it is a transport failure ({@link ServiceTransportError.unserved}); an undeclared method
 * reads it as a verdict, as it always has.
 */
const PROXY_STATUSES: readonly number[] = [502, 503, 504];

/** How one delivery is made — set by the method's declared retry (see {@link ServiceMethodRetry}). */
type Delivery = {
  /** Whether a delivery whose answer was not read may be sent again (a read; a keyed write; a method declared `{ redeliver: true }`). */
  redeliverable: boolean;
  /** The first-contact bound, when the delivery has one. */
  contactTimeoutMs?: number;
  /** The call's own headers (an idempotency key). */
  headers?: { [headerName: string]: string };
  /** Whether the method is declared `'read'`: the delivery carries {@link DECLARED_READ_HEADER}. */
  declaredRead?: boolean;
  /** The call's clock, when the call is under the application's limit (see {@link CallClock}): the delivery is given up when it runs out, and carries the limit in {@link CALL_TIMEOUT_HEADER}. */
  clock?: CallClock;
};

const getGlobal = (): any => (typeof window !== 'undefined' ? window : globalThis);

export class ServiceClient {
  private static requestCounter = 1;

  /**
   * The client's own log line per redelivery (`Redelivering`, at WARN): the method, which delivery
   * leaves next of how many, why the last one was abandoned — a first-contact timeout, the body's
   * timeout, or the network — the milliseconds since the first delivery left, and the server's
   * request id when the lost answer's headers had arrived. A page that ships its warnings to the
   * server reports every redelivery it makes, so a storm of them is measured where it starts.
   */
  private static logger = new Logger({ name: 'ServiceClient' });

  /**
   * WHAT A CALL WRITES TO THE CONSOLE: one line as it leaves and one as its answer arrives, each
   * naming the call's path under its request number. What the call sent and what came back are
   * written under those lines only where the page's own storage holds this key with the value
   * `on`, which a developer sets by hand in the browser:
   * `localStorage.setItem('serviceClient.writeCallBodies', 'on')`. Off unless set, and off where
   * there is no such storage.
   */
  private static readonly CALL_BODIES_SWITCH = 'serviceClient.writeCallBodies';

  /** The jitter's draw in [0, 1) — the one source of randomness in the redelivery series. */
  private static random: () => number = Math.random;

  /**
   * Ambient client-context headers attached to every service request this client sends.
   *
   * Some request context is transport-level, not argument-level: it describes the CLIENT
   * CONNECTION issuing the call, not the call itself — e.g. the socket.io connection id the
   * issuing browser tab currently holds, which server-side emitters use to mark events as
   * self-originated so the authoring tab can drop its own echo. Threading that through every
   * service method signature (and through generic layers like the db service or the
   * transaction runner, whose APIs must stay transport-agnostic) would smear one concept
   * across every call site; a request header carries it once, here, at the one place every
   * service call already flows through.
   *
   * ONE slot by design: there is one owner of client-context headers per app (the module that
   * owns the client's ambient identity — e.g. @n3xah/util-common's OriginSocketContext).
   * Reserved headers (Content-Type) always win over provider-supplied ones.
   */
  private static defaultHeadersProvider: ServiceRequestHeadersProvider | undefined;

  static setDefaultHeadersProvider(provider: ServiceRequestHeadersProvider | undefined): void {
    ServiceClient.defaultHeadersProvider = provider;
  }

  /**
   * Ambient transport options for every service request this client sends — the request-init
   * twin of {@link setDefaultHeadersProvider}. Some transport state describes the CLIENT PAGE,
   * not the call: a page that is hiding or unloading must have every request it dispatches
   * outlive it (`keepalive`), or the writes it queued die with it. The provider is consulted
   * per request, at dispatch, with the service path and the body size, so an owner can decide
   * per request; the browser's keepalive cap is the client's own to count
   * ({@link KEEPALIVE_BUDGET_BYTES}), so an owner asks for keepalive and the client sets it
   * while the budget allows.
   *
   * ONE slot by design: one owner of page lifecycle per app. Reserved init fields (method,
   * body, headers, credentials, redirect) always win over provider-supplied ones.
   */
  static setRequestInitProvider(provider: ServiceRequestInitProvider | undefined): void {
    getGlobal()[REQUEST_INIT_PROVIDER_GLOBAL_KEY] = provider;
  }

  private static requestInitProvider(): ServiceRequestInitProvider | undefined {
    return getGlobal()[REQUEST_INIT_PROVIDER_GLOBAL_KEY];
  }

  /**
   * The limit every call ends at: the application's own number of milliseconds, the same for every
   * call this client sends. A method's own bounds (a declared method's first-contact watchdog, the
   * body's bound) describe that METHOD; this describes the APPLICATION — how long a caller of any
   * method may be kept waiting for an answer before the wait is given up, so that nothing waits
   * without end on a request that will never be answered.
   *
   * One clock for a whole call: it starts as the call's first delivery leaves (for a debounced
   * call, when the debouncer runs it) and runs until the call's answer is read in full, the body
   * included, across every redelivery and every pause between two. When it runs out, the request on
   * the wire is given up (its signal aborted) and the call rejects with a
   * {@link ServiceTransportError} — `stalled`, with `reachedServer` false before the response
   * headers and true once they have arrived; a call waiting between two deliveries rejects with
   * its last delivery's failure, as that delivery threw it; and nothing more of the call leaves.
   * The server does not cancel a method a client gives up: the limit ends the caller's wait, never
   * the server's work.
   *
   * A method that honestly runs long (a large body to send or to read, long work on the server
   * before it answers) declares so at the service factory (see `ServiceLongRunningConfig`), and its
   * calls get no clock. Every delivery of a clocked call tells the server the limit in one request
   * header ({@link CALL_TIMEOUT_HEADER}), and the server says in its own log when such a call's run
   * is still going at half of it (see the executor's `CALL_TIMEOUT_MARK_MESSAGE`) — which is how a
   * method whose run is long, and that did not declare it, is heard of.
   *
   * `undefined` clears the limit. With none set — the default — no call is clocked and every
   * delivery is made exactly as its method declared. Anything but a positive, finite number of
   * milliseconds that a timer can keep is refused: a limit above {@link MAX_CALL_TIMEOUT_MS} would
   * not be kept — its timer would fire at once, or at a wrong time, and end every call with it. The
   * limit is read as each call starts: setting or clearing it does not touch a call already under
   * way.
   *
   * ONE slot by design, on the global object: one owner of the limit per page, read by every copy
   * of this module in it.
   */
  static setCallTimeoutMs(timeoutMs: number | undefined): void {
    if (timeoutMs !== undefined && !(timeoutMs > 0 && timeoutMs <= MAX_CALL_TIMEOUT_MS)) {
      throw new Error(
        `ServiceClient.setCallTimeoutMs: a call's limit is a positive, finite number of milliseconds no larger than a timer can keep (${MAX_CALL_TIMEOUT_MS}), or undefined for no limit — got ${String(timeoutMs)}`
      );
    }
    getGlobal()[CALL_TIMEOUT_GLOBAL_KEY] = timeoutMs;
  }

  /**
   * A method with a retry declaration is never debounced: the debouncer runs the call later and
   * hands the caller nothing, so the call's value and the typed transport error the declaration
   * exists to deliver would reach no one. Refused here, where the two meet — by the constructor,
   * and by the service factory as soon as it is handed both configs (at the consumer's module
   * load, before any service is made). `method` names the method for the message.
   */
  static refuseDebouncedDeclaration(method: string, debounced: boolean, retry: ServiceMethodRetry | undefined): void {
    if (debounced && ServiceClient.isDeclared(retry)) {
      throw new Error(
        `${method}: a method with a retry declaration cannot be debounced — the debouncer runs the call later and hands its result and its typed transport error to no one. Declare the retry or the debounce, not both.`
      );
    }
  }

  /**
   * @param longRunning whether the method declared at the service factory that it runs long (see
   *   `ServiceLongRunningConfig`): its calls get no clock under the limit an application sets for
   *   every call ({@link ServiceClient.setCallTimeoutMs})
   */
  constructor(
    private servicePath: string,
    private serviceMethod: Method,
    private debouncer?: Debouncer,
    private retry?: ServiceMethodRetry,
    private longRunning?: boolean
  ) {
    ServiceClient.refuseDebouncedDeclaration(servicePath, debouncer !== undefined, retry);
  }

  async send(...args: any[]): Promise<any> {
    const execute = () => this.executeWithRetry(args);
    if (this.debouncer) {
      return this.debouncer.debounce(execute, args);
    } else {
      return execute();
    }
  }

  /**
   * Every call passes here, as its first delivery is about to leave. It is delivered under the
   * method's declared retry (see {@link ServiceMethodRetry}) — and, where the application set a limit
   * for every call and the method did not declare that it runs long, under one clock for the whole
   * call (see {@link ServiceClient.setCallTimeoutMs}), started here. With no limit set this is the
   * declared delivery and nothing else.
   */
  private executeWithRetry(args: any[]): Promise<any> {
    const callTimeoutMs = this.longRunning ? undefined : ServiceClient.callTimeoutMs();
    if (callTimeoutMs === undefined) {
      return this.deliverAsDeclared(args, undefined);
    }
    return this.deliverUnderClock(args, new CallClock(callTimeoutMs));
  }

  /**
   * A call under the application's limit: delivered as its method declared, with its clock already
   * running, and the clock stopped when the call settles — however it settles — so that no timer is
   * left behind.
   */
  private async deliverUnderClock(args: any[], clock: CallClock): Promise<any> {
    try {
      return await this.deliverAsDeclared(args, clock);
    } finally {
      clock.stop();
    }
  }

  /** The delivery under the method's declared retry (see {@link ServiceMethodRetry}); `clock` is the call's own, when the call has one. */
  private deliverAsDeclared(args: any[], clock: CallClock | undefined): Promise<any> {
    if (this.retry === 'read') {
      return this.deliverUnderPolicy(args, undefined, READ_CONTACT_TIMEOUT_MS, true, clock);
    }
    if (ServiceClient.isKeyed(this.retry)) {
      return this.deliverUnderPolicy(
        args,
        ServiceClient.mintIdempotencyKey(),
        this.retry.contactTimeoutMs,
        false,
        clock
      );
    }
    if (ServiceClient.isRedelivered(this.retry)) {
      return this.deliverUnderPolicy(args, undefined, this.retry.contactTimeoutMs, false, clock);
    }
    if (typeof this.retry === 'number' && this.retry > 0) {
      return this.deliverWithRetries(args, this.retry, clock);
    }
    return this.deliver(args, { redeliverable: false, clock });
  }

  /**
   * The policy for a declared method: every delivery under the first-contact watchdog when the
   * method has one (`contactTimeoutMs` — a read's is {@link READ_CONTACT_TIMEOUT_MS}; a keyed write
   * and a method declared `{ redeliver: true }` have none unless they named one) and under the body
   * bound; a delivery whose answer was not read is
   * redelivered as a fresh request after a jittered exponential pause, while the budget and the
   * total bound allow and the call's clock, when it has one, has not run out; a response of any
   * status is never redelivered. The last transport error
   * carries the count of deliveries made. An idempotent method's key rides every delivery of the call.
   */
  private async deliverUnderPolicy(
    args: any[],
    idempotencyKey: string | undefined,
    contactTimeoutMs: number | undefined,
    declaredRead: boolean,
    clock: CallClock | undefined
  ): Promise<any> {
    const headers = idempotencyKey === undefined ? undefined : { [IDEMPOTENCY_KEY_HEADER]: idempotencyKey };
    const startedAt = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.deliver(args, { redeliverable: true, contactTimeoutMs, headers, declaredRead, clock });
      } catch (error) {
        if (!ServiceTransportError.is(error)) {
          throw error;
        }
        error.attempts = attempt;
        if (attempt > REDELIVERY_BUDGET) {
          throw error;
        }
        const pause = ServiceClient.redeliveryPause(attempt - 1);
        if (ServiceClient.seriesIsOver(startedAt, pause, clock)) {
          throw error;
        }
        ServiceClient.logger.warn({
          message: 'Redelivering',
          obj: {
            servicePath: this.servicePath,
            attempt: attempt + 1,
            of: REDELIVERY_BUDGET + 1,
            reason: ServiceClient.redeliveryReason(error),
            elapsedMs: Date.now() - startedAt,
            ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
          },
        });
        await ServiceClient.pause(pause);
        // Checked again on the far side of the pause: a timer fires late when the page was
        // suspended under it (a phone backgrounded mid-series resumes with the clock minutes on),
        // and a redelivery that leaves then is past the bound by any clock but the timer's. The
        // call's own clock, when it has one, can run out under the pause too.
        if (ServiceClient.seriesIsOver(startedAt, 0, clock)) {
          throw error;
        }
      }
    }
  }

  /**
   * The per-method count: the delivery is retried `retries` times after ANY failure — a server's
   * verdict included — one second apart, while the call's clock, when it has one, has not run out:
   * once it has, nothing more of the call leaves, and the call rejects with its last delivery's
   * failure as that delivery threw it.
   */
  private async deliverWithRetries(args: any[], retries: number, clock: CallClock | undefined): Promise<any> {
    const maxAttempts = 1 + retries;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await this.deliver(args, { redeliverable: false, clock });
      } catch (error) {
        // The call's clock is read before the wait (when it ran out under the delivery that just
        // failed, there is nothing to wait for) and again after it (it can run out under the wait).
        if (attempt === maxAttempts - 1 || clock?.ranOut) {
          throw error;
        }
        await ServiceClient.pause(1000);
        if (clock?.ranOut) {
          throw error;
        }
      }
    }
  }

  /**
   * One delivery: serialize, send, deserialize — its path written to the console under its request
   * number, and what it sent and what came back only where the switch is set (`CALL_BODIES_SWITCH`).
   */
  private async deliver(args: any[], delivery: Delivery): Promise<any> {
    const serializedArgs = Serializer.serialize(args);
    const requestNumber = ServiceClient.requestCounter;
    ServiceClient.requestCounter++;
    const writeBodies = ServiceClient.writesCallBodies();
    const sending = `[#${requestNumber}] Sending service request: ${this.servicePath}`;
    console.groupCollapsed(writeBodies ? `${sending}, args:` : sending);
    if (writeBodies) {
      console.log(args);
    }
    console.groupEnd();
    const serializedReturn = await this._send(this.servicePath, serializedArgs, delivery);
    // An answer with no text is an undefined return (a method that returned nothing).
    const deserializedReturn = serializedReturn === undefined ? undefined : Serializer.deserialize(serializedReturn);
    const received = `[#${requestNumber}] Received service response: ${this.servicePath}`;
    console.groupCollapsed(
      writeBodies ? `${received}, return:${isVoidReturnType(this.serviceMethod) ? ' (void)' : ''}` : received
    );
    if (writeBodies) {
      console.log(deserializedReturn);
    }
    console.groupEnd();

    return deserializedReturn;
  }

  /**
   * The request on the wire — sent ONCE. A redeliverable delivery rides one abort signal from first
   * contact through the body: with `contactTimeoutMs`, the first-contact watchdog abandons the
   * request (its signal aborted — the browser drops the stalled transfer, so a redelivery is a fresh
   * request) when no response headers have arrived inside the bound, and once the headers have
   * arrived the body's own bound ({@link RESPONSE_BODY_TIMEOUT_MS}) takes over the same signal. A
   * delivery of a call under the application's limit ({@link ServiceClient.setCallTimeoutMs}) rides
   * a signal too, whatever its method declared: the call's clock gives the request up through that
   * one signal, and through the same stall mark, at whichever stage it runs out. Such a delivery
   * also tells the server the limit, in one request header ({@link CALL_TIMEOUT_HEADER}). A
   * request whose answer was not read — the transport rejected it, a clock gave it up, or the
   * connection died under the body — throws a {@link ServiceTransportError} (`reachedServer` false
   * before the headers, true after); a response read in full, of any status, is the server's
   * answer and is read as before. An undeclared method's request, in a call under no limit, carries
   * no signal, no bound and no such header, and reads its body as it always did; only the
   * transport's own rejection — and, under a limit, the limit's own end — is typed for it. A clock
   * that runs out while a response of another status than 200 is being read leaves that status's
   * own error.
   * A 502 / 503 / 504 with no server answer in its body is a proxy's, not the server's: a transport
   * failure for a redeliverable delivery ({@link ServiceTransportError.unserved}), a verdict for any
   * other. The delivery's `headers` are the call's own (an idempotency key), set after the ambient
   * provider's and under the reserved ones. The provider's keepalive ask is honoured inside the
   * page's budget ({@link KEEPALIVE_BUDGET_BYTES}), counted here before the request leaves.
   */
  private async _send(absoluteUrl: string, serializedArgs: string, delivery: Delivery) {
    const { contactTimeoutMs, headers, clock } = delivery;
    const bodyBytes = ServiceClient.utf8ByteLength(serializedArgs);
    const provided = ServiceClient.requestInitProvider()?.({ servicePath: absoluteUrl, bodyBytes });
    const keepalive =
      provided?.keepalive === true && bodyBytes + ServiceClient.keepaliveBytesInFlight() <= KEEPALIVE_BUDGET_BYTES;
    // One signal for a delivery, whichever clock gives it up: a redeliverable delivery's own bounds
    // (first contact, then the body), and the call's clock where the application set a limit. A
    // delivery under neither carries none — no bound of any kind, as it always was.
    const watchdog = delivery.redeliverable || clock ? new AbortController() : undefined;
    const init: RequestInit = {
      ...(watchdog ? { signal: watchdog.signal } : {}),
      ...(keepalive ? { keepalive: true } : {}),
      method: 'POST',
      body: serializedArgs,
      redirect: 'follow',
      credentials: 'same-origin',
      headers: {
        // Provider-supplied client-context headers first so reserved headers always win.
        ...(ServiceClient.defaultHeadersProvider ? ServiceClient.defaultHeadersProvider() : {}),
        ...(headers ?? {}),
        ...(delivery.declaredRead ? { [DECLARED_READ_HEADER]: 'true' } : {}),
        ...(clock ? { [CALL_TIMEOUT_HEADER]: String(clock.timeoutMs) } : {}),
        'Content-Type': 'application/json',
        Accept: SERIALIZED_RETURN_MEDIA_TYPE,
      },
    };
    // One stall mark too: whichever clock gives the request up sets it, and the mark decides the
    // error's kind.
    let stalled = false;
    const abandon = () => {
      stalled = true;
      watchdog?.abort();
    };
    const contactTimer = watchdog && contactTimeoutMs !== undefined ? setTimeout(abandon, contactTimeoutMs) : undefined;
    // This request is now the call's delivery on the wire: the call's clock, when it has one, gives
    // it up through the same signal and the same mark, at whichever stage it runs out.
    clock?.onWire(abandon);
    if (keepalive) {
      ServiceClient.addKeepaliveBytesInFlight(bodyBytes);
    }
    let response: Response;
    try {
      response = await fetch(new Request(absoluteUrl, init));
    } catch (error) {
      // A stall names the bound that gave the request up: the call's limit when its clock ran out,
      // the delivery's own first-contact bound otherwise.
      throw stalled
        ? ServiceTransportError.stalled(absoluteUrl, clock?.ranOut ? clock.timeoutMs : (contactTimeoutMs as number))
        : ServiceTransportError.failed(absoluteUrl, error);
    } finally {
      if (contactTimer) {
        clearTimeout(contactTimer);
      }
      if (keepalive) {
        ServiceClient.addKeepaliveBytesInFlight(-bodyBytes);
      }
    }

    // The headers are here: the server handled the call. For a redeliverable delivery the body's
    // bound arms the same signal; an undeclared method's body is held to no clock of its own (only
    // to the call's, when it has one).
    const bodyTimer = delivery.redeliverable ? setTimeout(abandon, RESPONSE_BODY_TIMEOUT_MS) : undefined;
    try {
      if (response.status != 200) {
        const verdict = await this.readVerdict(response, absoluteUrl);
        if (delivery.redeliverable && !verdict.fromServer && PROXY_STATUSES.includes(response.status)) {
          throw ServiceTransportError.unserved(absoluteUrl, response.status, response.statusText);
        }
        throw new Error(verdict.message);
      }
      return await this.readAnswer(response, absoluteUrl, delivery.redeliverable, () => stalled, clock);
    } finally {
      if (bodyTimer) {
        clearTimeout(bodyTimer);
      }
    }
  }

  /**
   * The answer: the serialized return, as the server wrote it. Under {@link SERIALIZED_RETURN_MEDIA_TYPE}
   * the body IS the serialized text (an empty body is an answer with no text — an undefined
   * return); under any other type the body is an earlier server's envelope, `{ serializedReturn }`,
   * or its `{ error }`. For a redeliverable delivery a body the bound abandoned, or that the
   * connection died under (the transport's TypeError), is a lost answer — typed, carrying the
   * server's request id when the headers named one, so the method may redeliver it; an undeclared
   * method's body read fails as it always did. A body the call's own clock gave up — the limit the
   * application set, run out with the body still arriving — is a lost answer for EVERY delivery, an
   * undeclared one too: typed, in words of its own, and never redelivered. A body that arrived but
   * is not what the type says stays the parse error it always was: the server answered.
   */
  private async readAnswer(
    response: Response,
    absoluteUrl: string,
    redeliverable: boolean,
    bodyStalled: () => boolean,
    clock: CallClock | undefined
  ): Promise<string | undefined> {
    const contentType = response.headers.get('content-type') ?? '';
    const serializedForm = contentType.includes(SERIALIZED_RETURN_MEDIA_TYPE);
    let body: any;
    try {
      body = serializedForm ? await response.text() : await response.json();
    } catch (error) {
      if (clock?.ranOut) {
        throw ServiceTransportError.answerLost(absoluteUrl, {
          stalled: true,
          callTimeoutMs: clock.timeoutMs,
          requestId: ServiceClient.requestIdOf(response),
        });
      }
      if (!redeliverable) {
        throw error;
      }
      const requestId = ServiceClient.requestIdOf(response);
      if (bodyStalled()) {
        throw ServiceTransportError.answerLost(absoluteUrl, {
          stalled: true,
          boundMs: RESPONSE_BODY_TIMEOUT_MS,
          requestId,
        });
      }
      if (error instanceof TypeError) {
        throw ServiceTransportError.answerLost(absoluteUrl, { stalled: false, cause: error, requestId });
      }
      throw error;
    }
    if (serializedForm) {
      return body === '' ? undefined : body;
    }
    if (body.error) {
      throw new Error(body.error);
    }
    return body.serializedReturn;
  }

  /** The server's request id off the response headers ({@link REQUEST_ID_HEADER}); none when the server set none. */
  private static requestIdOf(response: Response): string | undefined {
    const value = response.headers.get(REQUEST_ID_HEADER);
    return value === null || value === '' ? undefined : value;
  }

  /** Why the last delivery was abandoned, in the log line's three words. */
  private static redeliveryReason(error: ServiceTransportError): 'first-contact timeout' | 'body timeout' | 'network' {
    if (!error.stalled) {
      return 'network';
    }
    return error.reachedServer ? 'body timeout' : 'first-contact timeout';
  }

  /**
   * A non-200 response's verdict. The server puts the thrown error's message in the response body
   * ({ error: message }) — the router's shape, `fromServer` true. A body that is not that shape
   * (older servers sent no message; a proxy's page is not JSON at all) is read as the status text,
   * `fromServer` false.
   */
  private async readVerdict(
    response: Response,
    absoluteUrl: string
  ): Promise<{ fromServer: boolean; message: string }> {
    try {
      const body = await response.json();
      if (typeof body?.error === 'string' && body.error) {
        return { fromServer: true, message: body.error };
      }
    } catch (parseError) {
      // body was not JSON; fall through to statusText
    }

    return {
      fromServer: false,
      message: `Failed to process service request: ${absoluteUrl}, error: ${response.statusText}`,
    };
  }

  /** Whether `retry` declares anything: a read, an idempotent write, a method safe to send twice, or a positive count. */
  private static isDeclared(retry: ServiceMethodRetry | undefined): boolean {
    if (retry === 'read') {
      return true;
    }
    if (ServiceClient.isKeyed(retry) || ServiceClient.isRedelivered(retry)) {
      return true;
    }
    return typeof retry === 'number' && retry > 0;
  }

  /** Whether `retry` is the keyed form, `{ idempotent: true }`. */
  private static isKeyed(
    retry: ServiceMethodRetry | undefined
  ): retry is { idempotent: true; contactTimeoutMs?: number } {
    return typeof retry === 'object' && retry !== null && 'idempotent' in retry && retry.idempotent === true;
  }

  /** Whether `retry` is the form with no key, `{ redeliver: true }`. */
  private static isRedelivered(
    retry: ServiceMethodRetry | undefined
  ): retry is { redeliver: true; contactTimeoutMs?: number } {
    return typeof retry === 'object' && retry !== null && 'redeliver' in retry && retry.redeliver === true;
  }

  /** The n-th redelivery's pause: full jitter over the capped exponential series (see {@link REDELIVERY_BASE_MS}). */
  private static redeliveryPause(n: number): number {
    const ceiling = Math.min(REDELIVERY_CAP_MS, REDELIVERY_BASE_MS * Math.pow(2, n));
    return Math.floor(ServiceClient.random() * ceiling);
  }

  /**
   * Whether a series sends nothing more: `afterMs` from now it would be past its own total bound
   * ({@link REDELIVERY_TOTAL_BOUND_MS}, counted from `startedAt`, when its first delivery left), or
   * the call's clock, when it has one, has run out ({@link ServiceClient.setCallTimeoutMs}). Read
   * before a redelivery's pause, with the pause counted, and again after it.
   */
  private static seriesIsOver(startedAt: number, afterMs: number, clock: CallClock | undefined): boolean {
    return Date.now() + afterMs - startedAt >= REDELIVERY_TOTAL_BOUND_MS || clock?.ranOut === true;
  }

  private static pause(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * A key no two calls share: 16 random bytes in the UUID (version 4) layout, from the platform's
   * random source — available in every page, secure context or not, and in node.
   */
  private static mintIdempotencyKey(): string {
    const bytes = new Uint8Array(16);
    getGlobal().crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
      hex += (bytes[i] < 0x10 ? '0' : '') + bytes[i].toString(16);
    }
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  /** The page's keepalive bytes in flight (every module copy counts on the one slot). */
  private static keepaliveBytesInFlight(): number {
    const held = getGlobal()[KEEPALIVE_IN_FLIGHT_GLOBAL_KEY];
    return typeof held === 'number' ? held : 0;
  }

  /** The limit every call ends at, off the page's one slot ({@link ServiceClient.setCallTimeoutMs}); undefined when the application set none. */
  private static callTimeoutMs(): number | undefined {
    return getGlobal()[CALL_TIMEOUT_GLOBAL_KEY];
  }

  /** Whether the page's storage holds the switch for a call's bodies: off where there is no storage, or it cannot be read. */
  private static writesCallBodies(): boolean {
    try {
      return getGlobal().localStorage?.getItem(ServiceClient.CALL_BODIES_SWITCH) === 'on';
    } catch {
      return false;
    }
  }

  /** A keepalive request leaving (its body's bytes) or settling (the same bytes, negated). */
  private static addKeepaliveBytesInFlight(delta: number): void {
    getGlobal()[KEEPALIVE_IN_FLIGHT_GLOBAL_KEY] = Math.max(0, ServiceClient.keepaliveBytesInFlight() + delta);
  }

  /**
   * The bytes `fetch` puts on the wire for a string body (UTF-8) — what a browser counts
   * against its keepalive in-flight cap. A string's `length` is its UTF-16 code units, which
   * undercounts every non-ASCII character (up to 3×). Counted here, with no environment
   * dependency (jsdom test environments have no TextEncoder).
   */
  private static utf8ByteLength(text: string): number {
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 0x80) {
        bytes += 1;
      } else if (code < 0x800) {
        bytes += 2;
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        // A surrogate pair: one 4-byte character across two code units.
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }
}

/**
 * One call's clock under the limit its application set ({@link ServiceClient.setCallTimeoutMs}). It
 * starts when it is made — as the call's first delivery is about to leave — and the call stops it
 * when it settles. When it runs out the call has reached its limit: the delivery on the wire, if
 * the call has one there, is given up through that delivery's own signal and stall mark, and both
 * delivery loops read {@link CallClock.ranOut} before another delivery leaves, so nothing more of
 * the call is sent.
 */
class CallClock {
  /** Whether the clock ran out: the call reached its limit. Never set back. */
  ranOut = false;

  private readonly timer: ReturnType<typeof setTimeout>;

  /** Gives up the call's latest delivery; undefined until the first one leaves. */
  private abandonDelivery: (() => void) | undefined;

  /** @param timeoutMs the application's limit for a call, in milliseconds — kept for the error's message */
  constructor(readonly timeoutMs: number) {
    this.timer = setTimeout(() => {
      this.ranOut = true;
      this.abandonDelivery?.();
    }, timeoutMs);
  }

  /**
   * A delivery of the call is on the wire: `abandon` gives it up if the clock runs out before it
   * settles. Each delivery takes the place of the one before it, and the last is never taken down:
   * a call has one delivery on the wire at a time, and giving up one that has already settled does
   * nothing (between two deliveries the clock only marks the call as ended).
   */
  onWire(abandon: () => void): void {
    this.abandonDelivery = abandon;
  }

  /** The call settled: the clock is stopped, so no timer outlives the call. */
  stop(): void {
    clearTimeout(this.timer);
  }
}
