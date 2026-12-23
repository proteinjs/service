import { Interface, Method, TypeAliasDeclaration } from '@proteinjs/reflection';
import { Serializer } from '@proteinjs/serializer';
import { Logger, Log, DefaultLogWriter } from '@proteinjs/logger';
import { Service } from '../src/Service';
import { CALL_TIMEOUT_MARK_MESSAGE, ServiceExecutor } from '../src/ServiceExecutor';
import { ServiceRouter } from '../src/ServiceRouter';
import {
  CALL_TIMEOUT_HEADER,
  DECLARED_READ_HEADER,
  IDEMPOTENCY_KEY_HEADER,
  MAX_CALL_TIMEOUT_MS,
  SERIALIZED_RETURN_MEDIA_TYPE,
  ServiceClient,
  ServiceMethodRetry,
} from '../src/ServiceClient';

/**
 * The answer's form on the wire, negotiated per request so either side may be the older one for a
 * release: a client that names {@link SERIALIZED_RETURN_MEDIA_TYPE} in its `Accept` receives the
 * serialized text as the whole body under that type; a client that does not receives the envelope
 * (`{ serializedReturn }`) under application/json. The client reads both. The server's request id
 * (the response header the server set) is handed to the executor so its lines carry it; a host
 * that set none leaves the executor to mint its own. A call under the limit its application set
 * names that limit in one request header, and the router hands it to the run: a run still going at
 * half of it leaves one warn entry.
 */

type RouterInternals = { serviceExecutorMap: { [path: string]: ServiceExecutor } };
type ExecutorInternals = { logger: Logger };

const SERVICE_PATH = '/service/@test/test/TestService/doThing';

const createRouter = (service: Service, returnTypeName = 'Promise<string>') => {
  const returnType = { name: returnTypeName } as unknown as TypeAliasDeclaration;
  const method = new Method('doThing', returnType, true, false, false, false, 'public', []);
  const _interface = new Interface('@test/test', 'TestService', [], [method]);
  const router = new ServiceRouter();
  const executor = new ServiceExecutor(service, _interface, method);
  const entries: Log[] = [];
  (executor as unknown as ExecutorInternals).logger = new Logger({
    name: 'TestService.doThing',
    logWriter: { write: (log: Log) => entries.push(log) } as unknown as DefaultLogWriter,
  });
  (router as unknown as RouterInternals).serviceExecutorMap = { [SERVICE_PATH]: executor };
  return { router, entries };
};

type Sent = { status?: number; type?: string; body?: any };

const request = (router: ServiceRouter, headers: { [name: string]: string }, requestId?: string): Promise<Sent> => {
  const sent: Sent = {};
  const response: any = {
    status(code: number) {
      sent.status = code;
      return response;
    },
    type(mediaType: string) {
      sent.type = mediaType;
      return response;
    },
    send(body: any) {
      sent.body = body;
      return response;
    },
    getHeader: (name: string) => (name === 'X-Request-Id' ? requestId : undefined),
  };
  return router
    .onRequest({ path: SERVICE_PATH, body: Serializer.serialize(['a']), headers }, response)
    .then(() => sent);
};

const echo = {
  serviceMetadata: { auth: { public: true } },
  doThing: async (arg: string) => ({ got: arg }),
} as unknown as Service;

describe('the router: the form the client asked for', () => {
  it('an Accept naming the serialized form: the body is the serialized text itself, under that type', async () => {
    const { router } = createRouter(echo);
    const sent = await request(router, { accept: SERIALIZED_RETURN_MEDIA_TYPE });
    expect(sent).toEqual({ type: SERIALIZED_RETURN_MEDIA_TYPE, body: Serializer.serialize({ got: 'a' }) });
  });

  it('no such Accept (an earlier client): the envelope, as it always was', async () => {
    const { router } = createRouter(echo);
    const sent = await request(router, { accept: '*/*' });
    expect(sent).toEqual({ body: { serializedReturn: Serializer.serialize({ got: 'a' }) } });
  });

  it('an undefined return under the serialized form: an empty body', async () => {
    const { router } = createRouter({
      serviceMetadata: { auth: { public: true } },
      doThing: async () => undefined,
    } as unknown as Service);
    const sent = await request(router, { accept: SERIALIZED_RETURN_MEDIA_TYPE });
    expect(sent).toEqual({ type: SERIALIZED_RETURN_MEDIA_TYPE, body: '' });
  });

  it('a void method under the serialized form: an empty body too', async () => {
    const { router } = createRouter(
      { serviceMetadata: { auth: { public: true } }, doThing: async () => undefined } as unknown as Service,
      'Promise<void>'
    );
    const sent = await request(router, { accept: SERIALIZED_RETURN_MEDIA_TYPE });
    expect(sent).toEqual({ type: SERIALIZED_RETURN_MEDIA_TYPE, body: '' });
  });

  it('a verdict rides as { error } under its status whichever form was asked for', async () => {
    const { router } = createRouter({
      serviceMetadata: { auth: { public: true } },
      doThing: async () => {
        throw new Error('no such document');
      },
    } as unknown as Service);
    expect(await request(router, { accept: SERIALIZED_RETURN_MEDIA_TYPE })).toEqual({
      status: 400,
      body: { error: 'no such document' },
    });
    expect(await request(router, { accept: '*/*' })).toEqual({ status: 400, body: { error: 'no such document' } });
  });
});

describe("the router: the server's request id", () => {
  it("the id the server echoed on the response is the id on the method's Calling and Returning lines", async () => {
    const { router, entries } = createRouter(echo);
    await request(router, { accept: SERIALIZED_RETURN_MEDIA_TYPE }, 'req-0123456789abcdef');
    const ids = entries.filter((entry) => entry.logLevel === 'info').map((entry) => entry.obj.requestId);
    expect(ids).toEqual(['req-0123456789abcdef', 'req-0123456789abcdef']);
  });

  it('a host that set none: the executor mints one of its own, the same on both lines', async () => {
    const { router, entries } = createRouter(echo);
    await request(router, { accept: SERIALIZED_RETURN_MEDIA_TYPE });
    const ids = entries.filter((entry) => entry.logLevel === 'info').map((entry) => entry.obj.requestId);
    expect(ids[0]).toMatch(/^[0-9a-f]{8}$/);
    expect(ids[1]).toBe(ids[0]);
  });
});

describe('the router: the limit a caller clocked its call at', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /**
   * One request whose call-timeout header holds `value`, to a method that waits: `waitMs` pass, the
   * method is released and answers, and the entries that say the run was still going at half its
   * caller's limit are handed back.
   */
  const marksWhileWaiting = async (value: string, waitMs: number, requestId?: string): Promise<Log[]> => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { router, entries } = createRouter({
      serviceMetadata: { auth: { public: true } },
      doThing: async (arg: string) => {
        await held;
        return { got: arg };
      },
    } as unknown as Service);
    const answered = request(
      router,
      { accept: SERIALIZED_RETURN_MEDIA_TYPE, [CALL_TIMEOUT_HEADER.toLowerCase()]: value },
      requestId
    );
    await jest.advanceTimersByTimeAsync(waitMs);
    const marks = entries.filter((entry) => entry.message === CALL_TIMEOUT_MARK_MESSAGE);
    release();
    await answered;
    return marks;
  };

  it('a request that names a limit, its method still waiting at half of it, leaves one warn entry with the request’s id and the limit; a value that is no number a timer can hold leaves none, however long the method waits', async () => {
    const limitMs = 60_000;
    const marks = await marksWhileWaiting(String(limitMs), limitMs / 2, 'req-0123456789abcdef');
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({
      logLevel: 'warn',
      obj: { requestId: 'req-0123456789abcdef', callTimeoutMs: limitMs },
    });

    // Text that is no number, zero, a negative, and a number past the largest delay a timer holds.
    for (const value of ['soon', '0', String(-limitMs), String(MAX_CALL_TIMEOUT_MS + 1)]) {
      expect(await marksWhileWaiting(value, MAX_CALL_TIMEOUT_MS)).toEqual([]);
    }
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('the client: what it sends and what it reads', () => {
  beforeAll(() => {
    global.Request = class {
      constructor(
        public url: string,
        public init: any
      ) {}
    } as any;
  });

  const createClient = (retry?: ServiceMethodRetry) => {
    const method = new Method('doThing', undefined, true, false, false, false, 'public', []);
    return new ServiceClient(SERVICE_PATH, method, undefined, retry);
  };
  const sentInit = () => (global.fetch as jest.Mock).mock.calls[0][0].init;
  const answer = (contentType: string, body: string) => async () => ({
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'content-type': contentType }),
    text: async () => body,
    json: async () => JSON.parse(body),
  });

  it('every request names the serialized form in its Accept', async () => {
    global.fetch = jest.fn(answer(SERIALIZED_RETURN_MEDIA_TYPE, Serializer.serialize('ok'))) as any;
    await createClient().send('a');
    expect(sentInit().headers.Accept).toBe(SERIALIZED_RETURN_MEDIA_TYPE);
  });

  it('a declared read carries the declared-read header; an undeclared call and a keyed write do not', async () => {
    global.fetch = jest.fn(answer(SERIALIZED_RETURN_MEDIA_TYPE, Serializer.serialize('ok'))) as any;
    await createClient('read').send('a');
    expect(sentInit().headers[DECLARED_READ_HEADER]).toBe('true');
    expect(sentInit().headers[IDEMPOTENCY_KEY_HEADER]).toBeUndefined();

    global.fetch = jest.fn(answer(SERIALIZED_RETURN_MEDIA_TYPE, Serializer.serialize('ok'))) as any;
    await createClient().send('a');
    expect(sentInit().headers[DECLARED_READ_HEADER]).toBeUndefined();

    global.fetch = jest.fn(answer(SERIALIZED_RETURN_MEDIA_TYPE, Serializer.serialize('ok'))) as any;
    await createClient({ idempotent: true }).send('a');
    expect(sentInit().headers[DECLARED_READ_HEADER]).toBeUndefined();
    expect(typeof sentInit().headers[IDEMPOTENCY_KEY_HEADER]).toBe('string');
  });

  it('under a limit the application set for every call, a call’s request names that limit in the call-timeout header, as text', async () => {
    const limitMs = 60_000;
    try {
      ServiceClient.setCallTimeoutMs(limitMs);
      global.fetch = jest.fn(answer(SERIALIZED_RETURN_MEDIA_TYPE, Serializer.serialize('ok'))) as any;
      await createClient().send('a');
      expect(sentInit().headers[CALL_TIMEOUT_HEADER]).toBe(String(limitMs));
    } finally {
      ServiceClient.setCallTimeoutMs(undefined);
    }
  });

  it('a call that is not clocked names no limit: with no limit set, and under a limit for a method that declared that it runs long', async () => {
    global.fetch = jest.fn(answer(SERIALIZED_RETURN_MEDIA_TYPE, Serializer.serialize('ok'))) as any;
    await createClient().send('a');
    expect(sentInit().headers[CALL_TIMEOUT_HEADER]).toBeUndefined();

    try {
      ServiceClient.setCallTimeoutMs(60_000);
      global.fetch = jest.fn(answer(SERIALIZED_RETURN_MEDIA_TYPE, Serializer.serialize('ok'))) as any;
      const method = new Method('doThing', undefined, true, false, false, false, 'public', []);
      await new ServiceClient(SERVICE_PATH, method, undefined, undefined, true).send('a');
      expect(sentInit().headers[CALL_TIMEOUT_HEADER]).toBeUndefined();
    } finally {
      ServiceClient.setCallTimeoutMs(undefined);
    }
  });

  it('the serialized form: the body is the value', async () => {
    global.fetch = jest.fn(
      answer(`${SERIALIZED_RETURN_MEDIA_TYPE}; charset=utf-8`, Serializer.serialize({ rows: [1, 2, 3] }))
    ) as any;
    await expect(createClient().send('a')).resolves.toEqual({ rows: [1, 2, 3] });
  });

  it('the serialized form, an empty body: an undefined return', async () => {
    global.fetch = jest.fn(answer(SERIALIZED_RETURN_MEDIA_TYPE, '')) as any;
    await expect(createClient().send('a')).resolves.toBeUndefined();
  });

  it("an earlier server's envelope under application/json: the value, as it always was", async () => {
    global.fetch = jest.fn(
      answer(
        'application/json; charset=utf-8',
        JSON.stringify({ serializedReturn: Serializer.serialize({ rows: [1] }) })
      )
    ) as any;
    await expect(createClient().send('a')).resolves.toEqual({ rows: [1] });
  });

  it("an earlier server's envelope with no return: undefined", async () => {
    global.fetch = jest.fn(answer('application/json; charset=utf-8', '{}')) as any;
    await expect(createClient().send('a')).resolves.toBeUndefined();
  });
});
