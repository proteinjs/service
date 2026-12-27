/**
 * The one word the router's failure body carries, so the client knows which of the two a non-200
 * answer was: a refusal the operation made on purpose (`refusal`, thrown as `ServiceRefusal`) or a
 * failure (`fault`, thrown as {@link ServiceFault}). A route that answers its own failures uses
 * the same word, so a route's fault is one kind, not two.
 */
export type ServiceAnswerKind = 'refusal' | 'fault';

/** The body a non-200 answer carries: the message, which of the two it is, and for a fault whether the server wrote its ERROR line. */
export type ServiceFailureBody = { error: string; kind: ServiceAnswerKind; written?: boolean };

/**
 * A service call the SERVER answered as failed: the method threw something that was not a
 * refusal, or the server failed around it. The client throws it for every non-200 answer that is
 * not a refusal and not a proxy's page in the server's place (that one stays a
 * `ServiceTransportError`).
 *
 * `written` says whether the server wrote its own ERROR line for it: true when the router's body
 * says so (the executor writes one "Failed" line for every fault it answers), false when the
 * answer did not come from the server's router at all (a body that is not its shape under a status
 * that is not a proxy's). A fault the server wrote is already on its way to whoever reads the
 * server's errors; one it did not write is heard only if the app reports it.
 *
 * `servicePath` is the call's name (`/service/<package>/<Service>/<method>`), never an address
 * with ids. Read by shape ({@link ServiceFault.is}), so an error thrown through a duplicate copy of
 * this package is still one.
 */
export class ServiceFault extends Error {
  private static readonly NAME = 'ServiceFault';
  /** The call's name: the service path the request was for. */
  readonly servicePath: string;
  /** The answer's status. */
  readonly status: number;
  /** Whether the server wrote its ERROR line for this fault (see the class doc). */
  readonly written: boolean;

  constructor(message: string, options: { servicePath: string; status: number; written: boolean }) {
    super(message);
    this.name = ServiceFault.NAME;
    Object.setPrototypeOf(this, ServiceFault.prototype);
    this.servicePath = options.servicePath;
    this.status = options.status;
    this.written = options.written;
  }

  /** Whether `error` is a fault the server answered: the fault's name and its `written` flag. */
  static is(error: unknown): error is ServiceFault {
    const candidate = error as { name?: unknown; written?: unknown } | null | undefined;
    return candidate?.name === ServiceFault.NAME && typeof candidate.written === 'boolean';
  }
}
