/**
 * Service log shape: service args and returns are user content (chat/thought text joined to
 * user identity), and info level is what ships to Cloud Logging — in prod that was ~300k
 * entries/day of full row payloads + user emails, and in dev the same dumps fueled an OOM
 * (8.35M log lines in 43 min). Contract under test:
 *
 *  1. Info-level entries NEVER carry payload contents — not arg values, not return values,
 *     not email-shaped strings — in any environment, under any env flag (the old
 *     DETAILED_SERVICE_LOGS re-route is gone; setting it must change nothing). The summary
 *     envelope stays: functionName, requestId, durationMs, and payload shapes
 *     (types/counts/byte sizes).
 *  2. Full arg/return dumps live at debug, correlated to their info entries by requestId.
 *  3. Failure paths (awaited and doNotAwait-detached) log error entries with the envelope and
 *     the error — no payloads.
 *  4. A method can keep its arguments out of the log altogether (`serviceMetadata.secretArgsMethod`,
 *     for arguments a person typed as a secret): then no entry at any level carries them — not
 *     their contents at debug, and not their kinds or sizes at info. The envelope stays, and the
 *     answer is logged as any answer is.
 *  5. A run whose caller clocked the call says ONE warn entry when it is still going at half the
 *     caller's limit: the envelope and the limit, no payload. A run that settled before that mark,
 *     a request that carried no limit, and the run a method that is not awaited leaves behind say
 *     none.
 */

import { Interface, Method, TypeAliasDeclaration } from '@proteinjs/reflection';
import { Serializer } from '@proteinjs/serializer';
import { Logger, Log, DefaultLogWriter } from '@proteinjs/logger';
import { Service } from '../src/Service';
import { CALL_TIMEOUT_MARK_MESSAGE, ServiceExecutor } from '../src/ServiceExecutor';

type ExecutorInternals = {
  logger: Logger;
};

const SECRET_ARG = 'user-chat-text-in-args-7d1f';
const SECRET_EMAIL = 'jane.doe-7d1f@example.com';
const SECRET_RETURN = 'private-thought-content-in-return-9c4e';
const SECRETS = [SECRET_ARG, SECRET_EMAIL, SECRET_RETURN];

// A non-void return type, so the executor's `Returning` (return-payload) path runs.
const stringReturnType = { name: 'Promise<string>' } as unknown as TypeAliasDeclaration;

const createExecutor = (service: Service, methodName: string, logLevel?: 'debug') => {
  const method = new Method(methodName, stringReturnType, true, false, false, false, 'public', []);
  const _interface = new Interface('@test/test', 'TestService', [], [method]);
  const executor = new ServiceExecutor(service, _interface, method);
  const entries: Log[] = [];
  const logger = new Logger({
    name: 'TestService.doThing',
    logLevel,
    logWriter: { write: (log: Log) => entries.push(log) } as unknown as DefaultLogWriter,
  });
  (executor as unknown as ExecutorInternals).logger = logger;
  return { executor, entries };
};

/** Run an echoing service call (secrets in args and return) and capture every log entry. */
const runSuccessfulCall = async (logLevel?: 'debug') => {
  const service = {
    serviceMetadata: { auth: { public: true } },
    doThing: async (_message: string, _row: { email: string }) => ({
      email: SECRET_EMAIL,
      content: SECRET_RETURN,
    }),
  } as unknown as Service;
  const { executor, entries } = createExecutor(service, 'doThing', logLevel);
  await executor.execute(Serializer.serialize([SECRET_ARG, { email: SECRET_EMAIL, body: SECRET_ARG }]));
  return entries;
};

/** Run a failing service call (secrets in args) and capture every log entry. */
const runFailingCall = async (logLevel?: 'debug') => {
  const service = {
    serviceMetadata: { auth: { public: true } },
    doThing: async (_message: string, _row: { email: string }) => {
      throw new Error('service failed');
    },
  } as unknown as Service;
  const { executor, entries } = createExecutor(service, 'doThing', logLevel);
  await expect(
    executor.execute(Serializer.serialize([SECRET_ARG, { email: SECRET_EMAIL, body: SECRET_ARG }]))
  ).rejects.toThrow('service failed');
  return entries;
};

/** Run a doNotAwait call whose detached promise rejects, and capture every log entry. */
const runDetachedFailingCall = async () => {
  const service = {
    serviceMetadata: { auth: { public: true }, doNotAwait: true },
    doThing: async (_message: string) => {
      throw new Error('detached failure');
    },
  } as unknown as Service;
  const { executor, entries } = createExecutor(service, 'doThing');
  await executor.execute(Serializer.serialize([SECRET_ARG]));
  // The detached rejection settles after the microtask queue drains; flush macrotasks so the
  // terminal catch has written its log entry.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  return entries;
};

const entryText = (entry: Log) => JSON.stringify({ ...entry, error: entry.error?.message });
const textAtLevel = (entries: Log[], logLevel: Log['logLevel']) =>
  entries
    .filter((entry) => entry.logLevel === logLevel)
    .map(entryText)
    .join('\n');

afterEach(() => {
  delete process.env.DETAILED_SERVICE_LOGS;
});

describe('info level: summary envelope only, zero payload contents', () => {
  it('logs no arg/return values and no email-shaped strings on success', async () => {
    const entries = await runSuccessfulCall();
    const infoText = textAtLevel(entries, 'info');
    for (const secret of SECRETS) {
      expect(infoText).not.toContain(secret);
    }
  });

  it('carries the summary envelope: functionName, requestId, durationMs, payload shapes', async () => {
    const entries = await runSuccessfulCall();
    const calling = entries.find((e) => e.message === 'Calling');
    const returning = entries.find((e) => e.message === 'Returning');
    expect(calling?.obj?.functionName).toBe('TestService.doThing');
    expect(calling?.obj?.requestId).toMatch(/^[0-9a-f]{8}$/);
    // Shapes, not contents: one summary per arg (a string and a 2-key object). An object's byte size
    // is not measured — that would be a serialization pass of its own; the answer's is (below).
    expect(calling?.obj?.args).toEqual([
      expect.stringMatching(/^string\(\d+B\)$/),
      expect.stringMatching(/^Object\(2 keys\)$/),
    ]);
    expect(returning?.obj?.functionName).toBe('TestService.doThing');
    expect(returning?.obj?.requestId).toBe(calling?.obj?.requestId);
    expect(typeof returning?.obj?.durationMs).toBe('number');
    expect(returning?.obj?.return).toMatch(/^Object\(2 keys, \d+B\)$/);
    // The answer's size and cost, read off the one serialized string; not a joined delivery.
    expect(typeof returning?.obj?.serializeMs).toBe('number');
    expect(returning?.obj?.bytes).toBe(
      Buffer.byteLength(Serializer.serialize({ email: SECRET_EMAIL, content: SECRET_RETURN }), 'utf8')
    );
    expect(returning?.obj?.coalesced).toBe(false);
  });

  it('no env flag re-routes payloads to info (DETAILED_SERVICE_LOGS is dead)', async () => {
    process.env.DETAILED_SERVICE_LOGS = 'true';
    const entries = await runSuccessfulCall();
    const infoText = textAtLevel(entries, 'info');
    for (const secret of SECRETS) {
      expect(infoText).not.toContain(secret);
    }
  });

  it('info entries stay payload-free even when debug logging is on', async () => {
    const entries = await runSuccessfulCall('debug');
    const infoText = textAtLevel(entries, 'info');
    for (const secret of SECRETS) {
      expect(infoText).not.toContain(secret);
    }
  });
});

describe('debug level: full arg/return dumps, requestId-correlated', () => {
  it('logs arg and return contents at debug', async () => {
    const entries = await runSuccessfulCall('debug');
    const debugText = textAtLevel(entries, 'debug');
    for (const secret of SECRETS) {
      expect(debugText).toContain(secret);
    }
  });

  it('debug dumps share the requestId of their info entries', async () => {
    const entries = await runSuccessfulCall('debug');
    const calling = entries.find((e) => e.message === 'Calling');
    const callingArgs = entries.find((e) => e.message === 'Calling (args)');
    const returningValue = entries.find((e) => e.message === 'Returning (value)');
    expect(callingArgs?.logLevel).toBe('debug');
    expect(returningValue?.logLevel).toBe('debug');
    expect(callingArgs?.obj?.requestId).toBe(calling?.obj?.requestId);
    expect(returningValue?.obj?.requestId).toBe(calling?.obj?.requestId);
  });

  it('at the default level, debug dumps are not written at all', async () => {
    const entries = await runSuccessfulCall();
    expect(entries.filter((e) => e.logLevel === 'debug')).toEqual([]);
  });
});

describe('failure paths: envelope + error, no payloads', () => {
  it('awaited failure: error entry has method identity and the error, no arg contents', async () => {
    const entries = await runFailingCall();
    const errorEntry = entries.find((entry) => entry.logLevel === 'error');
    expect(errorEntry?.error?.message).toBe('service failed');
    expect(errorEntry?.obj?.functionName).toBe('TestService.doThing');
    for (const secret of SECRETS) {
      expect(entryText(errorEntry as Log)).not.toContain(secret);
    }
  });

  it('doNotAwait detached failure: error entry has method identity and the error, no arg contents', async () => {
    const entries = await runDetachedFailingCall();
    const errorEntry = entries.find((entry) => entry.logLevel === 'error');
    expect(errorEntry?.error?.message).toBe('detached failure');
    expect(errorEntry?.obj?.functionName).toBe('TestService.doThing');
    expect(entryText(errorEntry as Log)).not.toContain(SECRET_ARG);
  });

  it('failing call with debug on: args still reach debug (the repro path stays debuggable)', async () => {
    const entries = await runFailingCall('debug');
    expect(textAtLevel(entries, 'debug')).toContain(SECRET_ARG);
    expect(textAtLevel(entries, 'info')).not.toContain(SECRET_ARG);
  });
});

describe('a method that keeps its arguments out of the log', () => {
  /** Run a call of `doThing` on a service that names `named` as keeping its arguments out, with debug on. */
  const runWithDebugOn = async (named: string) => {
    const service = {
      serviceMetadata: { auth: { public: true }, secretArgsMethod: { [named]: true } },
      doThing: async (_word: string, _row: { email: string }) => ({ content: SECRET_RETURN }),
    } as unknown as Service;
    const { executor, entries } = createExecutor(service, 'doThing', 'debug');
    await executor.execute(Serializer.serialize([SECRET_ARG, { email: SECRET_EMAIL, body: SECRET_ARG }]));
    return entries;
  };

  it('no entry at any level carries an argument, its kind or its size; the envelope and the answer are logged as ever', async () => {
    const entries = await runWithDebugOn('doThing');
    const everything = entries.map(entryText).join('\n');
    expect(everything).not.toContain(SECRET_ARG);
    expect(everything).not.toContain(SECRET_EMAIL);
    expect(entries.find((e) => e.message === 'Calling (args)')).toBeUndefined();
    const calling = entries.find((e) => e.message === 'Calling');
    expect(calling?.obj?.functionName).toBe('TestService.doThing');
    expect(calling?.obj?.requestId).toMatch(/^[0-9a-f]{8}$/);
    // Neither a kind nor a size nor a count of what was handed: no figure stands in what the entry says of them.
    expect(JSON.stringify(calling?.obj?.args)).not.toMatch(/\d|string|Object|Array/);
    // The answer is not an argument.
    expect(entries.find((e) => e.message === 'Returning')?.obj?.requestId).toBe(calling?.obj?.requestId);
    expect(textAtLevel(entries, 'debug')).toContain(SECRET_RETURN);
  });

  it('it is said method by method: a method the service does not name is logged as before', async () => {
    const entries = await runWithDebugOn('anotherMethod');
    expect(entries.find((e) => e.message === 'Calling')?.obj?.args).toEqual([
      expect.stringMatching(/^string\(\d+B\)$/),
      expect.stringMatching(/^Object\(2 keys\)$/),
    ]);
    expect(textAtLevel(entries, 'debug')).toContain(SECRET_ARG);
  });
});

describe('a run whose caller clocked the call, still going at half the caller’s limit', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const LIMIT_MS = 60_000;
  const marks = (entries: Log[]) => entries.filter((entry) => entry.message === CALL_TIMEOUT_MARK_MESSAGE);

  /** A service whose method waits until the case releases it; `metadata` joins its serviceMetadata. */
  const waiting = (metadata: { doNotAwait?: boolean } = {}) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const service = {
      serviceMetadata: { auth: { public: true }, ...metadata },
      doThing: async () => {
        await held;
        return 'done';
      },
    } as unknown as Service;
    return { service, release: () => release() };
  };

  it('says so once: a warn entry with the method, the run’s own request id, the limit and the time so far — none before the mark, never a second, and no timer left when the run settles', async () => {
    const { service, release } = waiting();
    const { executor, entries } = createExecutor(service, 'doThing');
    const settled = executor.execute(Serializer.serialize([]), { callTimeoutMs: LIMIT_MS });
    await jest.advanceTimersByTimeAsync(LIMIT_MS / 2 - 1);
    expect(marks(entries)).toEqual([]);

    await jest.advanceTimersByTimeAsync(1);
    expect(marks(entries)).toHaveLength(1);
    const [mark] = marks(entries);
    const requestId = entries.find((entry) => entry.message === 'Calling')?.obj?.requestId;
    expect(typeof requestId).toBe('string');
    expect(mark.logLevel).toBe('warn');
    // The whole of what the entry holds: the envelope and the limit, no argument and no answer.
    expect(mark.obj).toEqual({
      functionName: 'TestService.doThing',
      requestId,
      callTimeoutMs: LIMIT_MS,
      durationMs: LIMIT_MS / 2,
    });

    await jest.advanceTimersByTimeAsync(2 * LIMIT_MS);
    expect(marks(entries)).toHaveLength(1);
    release();
    await settled;
    expect(jest.getTimerCount()).toBe(0);
  });

  it('a run that settled before the mark, by an answer or by a failure, says nothing — not once time has passed the mark', async () => {
    const answers = createExecutor(
      { serviceMetadata: { auth: { public: true } }, doThing: async () => 'done' } as unknown as Service,
      'doThing'
    );
    await answers.executor.execute(Serializer.serialize([]), { callTimeoutMs: LIMIT_MS });
    const fails = createExecutor(
      {
        serviceMetadata: { auth: { public: true } },
        doThing: async () => {
          throw new Error('service failed');
        },
      } as unknown as Service,
      'doThing'
    );
    await expect(fails.executor.execute(Serializer.serialize([]), { callTimeoutMs: LIMIT_MS })).rejects.toThrow(
      'service failed'
    );

    await jest.advanceTimersByTimeAsync(LIMIT_MS);
    expect(marks(answers.entries)).toEqual([]);
    expect(marks(fails.entries)).toEqual([]);
  });

  it('a request that carried no limit says nothing however long its run', async () => {
    const { service, release } = waiting();
    const { executor, entries } = createExecutor(service, 'doThing');
    const settled = executor.execute(Serializer.serialize([]));
    await jest.advanceTimersByTimeAsync(10 * LIMIT_MS);
    expect(marks(entries)).toEqual([]);
    release();
    await settled;
  });

  it('a method that is not awaited says nothing for the run it leaves behind, however long that run goes on', async () => {
    const { service, release } = waiting({ doNotAwait: true });
    const { executor, entries } = createExecutor(service, 'doThing');
    await executor.execute(Serializer.serialize([]), { callTimeoutMs: LIMIT_MS });
    await jest.advanceTimersByTimeAsync(10 * LIMIT_MS);
    expect(marks(entries)).toEqual([]);
    release();
  });
});
