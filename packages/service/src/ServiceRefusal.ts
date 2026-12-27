/** The statuses a deliberate refusal answers with. */
export type ServiceRefusalStatus = 400 | 403 | 404 | 409 | 501;

/**
 * A refusal a service operation throws ON PURPOSE — the caller may not have this, or it does not
 * exist for them, or it conflicts with what is there, or this server as deployed cannot do it — as
 * opposed to a failure. It carries the HTTP status the router answers with and a message that is
 * safe for the wire (the caller reads it verbatim, in the same `{ error: <message> }` body every
 * thrown error gets).
 *
 * `ServiceExecutor` logs a refusal at WARN with its status and the operation's name — never as a
 * failure — and `ServiceRouter` answers with its status and the body word `refusal`, so the
 * client throws the same type, carrying the status and the call's name. Every other thrown error stays a failure:
 * logged at ERROR and answered 400. The one refusal the executor itself makes (a keyed call on a
 * multi-process server with no shared ledger, 501) it logs at ERROR: that one is a deployment's
 * misconfiguration, not a caller's.
 *
 * Read by shape ({@link ServiceRefusal.is}), so a refusal thrown through a duplicate copy of this
 * package is still one.
 */
export class ServiceRefusal extends Error {
  private static readonly NAME = 'ServiceRefusal';
  private static readonly STATUSES: readonly ServiceRefusalStatus[] = [400, 403, 404, 409, 501];
  readonly status: ServiceRefusalStatus;
  /**
   * The call's name (`/service/<package>/<Service>/<method>`), set where the client makes the
   * refusal from the server's answer; absent on the server, where the operation threw it.
   */
  readonly servicePath?: string;

  /**
   * @param status - 400 (the request cannot be done as asked), 403 (the caller may not), 404 (not
   *        there for this caller — the answer that leaks nothing about existence), 409 (it
   *        conflicts with what is there) or 501 (this server as deployed cannot do it).
   * @param message - What the caller reads; safe for the wire.
   * @param options - `servicePath`, the call's name, set by the client that read the answer.
   */
  constructor(status: ServiceRefusalStatus, message: string, options: { servicePath?: string } = {}) {
    super(message);
    this.name = ServiceRefusal.NAME;
    Object.setPrototypeOf(this, ServiceRefusal.prototype);
    this.status = status;
    if (options.servicePath !== undefined) {
      this.servicePath = options.servicePath;
    }
  }

  /** Whether `status` is one a refusal answers with. */
  static isRefusalStatus(status: unknown): status is ServiceRefusalStatus {
    return ServiceRefusal.STATUSES.includes(status as ServiceRefusalStatus);
  }

  /** Whether `error` is a refusal: the refusal's name and one of its statuses. */
  static is(error: unknown): error is ServiceRefusal {
    const candidate = error as { name?: unknown; status?: unknown } | null | undefined;
    return candidate?.name === ServiceRefusal.NAME && ServiceRefusal.isRefusalStatus(candidate.status);
  }
}
