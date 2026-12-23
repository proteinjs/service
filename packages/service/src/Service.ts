import { SerializableFunction, NotFunction } from '@proteinjs/serializer';
import { Loadable, SourceRepository } from '@proteinjs/reflection';
import { ServiceClient, ServiceMethodRetry } from './ServiceClient';
import { Debouncer, GetDebounceKey, isInstanceOf } from '@proteinjs/util';

type RemoveIndex<T> = {
  [K in keyof T as string extends K ? never : number extends K ? never : symbol extends K ? never : K]: T[K];
};
type KeysWithoutIndexSignature<T> = keyof RemoveIndex<T>;

// Get keys of T that are not in U
type Diff<T, U> = T extends U ? never : T;

// Get only the keys specific to T, excluding those from Service
type KeysWithoutService<T extends Service> = Diff<KeysWithoutIndexSignature<T>, KeysWithoutIndexSignature<Service>>;

/**
 * Per method, how the client may retry it — the declarer's assertion, never inferred from a name
 * (see {@link ServiceMethodRetry}): `'read'` for a method that reads and answers,
 * `{ idempotent: true }` for a write the server may see twice (one key per call, deduplicated on the
 * server), `{ redeliver: true }` for a method a second delivery does no harm to (no key, no bound of
 * its own for being slow unless it names one, never joined on the server), the earlier numeric count
 * where one is declared, nothing for every other method.
 */
export type ServiceRetryConfig<T extends Service> = {
  [K in KeysWithoutService<T>]?: ServiceMethodRetry;
};

/**
 * Per method, whether it runs long — the declarer's assertion, like the retry, never inferred from a
 * name: `true` for a method whose call may honestly outlast the limit an application sets for every
 * call (see {@link ServiceClient.setCallTimeoutMs}) — a large body to send or to read, long work on
 * the server before it answers. A call of such a method gets no clock under that limit and waits as
 * long as it takes; everything else about its delivery stays as its retry declaration says. Nothing
 * for every other method. It is not a retry declaration (a method that runs long may be debounced),
 * and with no limit set it changes nothing.
 */
export type ServiceLongRunningConfig<T extends Service> = {
  [K in KeysWithoutService<T>]?: true;
};

interface DebounceConfig {
  waitTime: number;
  getDebounceKey?: GetDebounceKey;
}

type MethodDebounceConfig<T extends Service> = {
  [K in KeysWithoutService<T>]?: DebounceConfig;
};

type MethodAwaitConfig = { [methodName: string]: boolean };

type MethodSecretArgsConfig = { [methodName: string]: boolean };

export type ServiceDebounceConfig<T extends Service> = MethodDebounceConfig<T> | Debouncer;

export interface Service extends Loadable {
  serviceMetadata?: {
    auth?: {
      /** If true, the user does not need to be logged in or have any roles to call this service. If blank, defaults to false. */
      public?: boolean;
      /** If true, the user does not need to have any roles to call this service, but must be logged in. If blank, defaults to false. */
      allUsers?: boolean;
      /** The user must be logged in and have these roles to call this service. If blank, defaults to requiring the 'admin' role. */
      roles?: string[];
      /**
       * The user must hold this abstract permission slug, resolved to roles at runtime through
       * the consumer app's `PermissionRolesMapping` (see `UserAuth.hasPermission`). Generic
       * services declare permissions; only the consumer names roles. Takes precedence over
       * `roles` when both are set. Admin passes every permission (break-glass).
       */
      permission?: string;
      /**
       * Custom auth function. If provided, all other auth properties are ignored.
       * @param methodName the name of the service method to be executed
       * @param args the args[] that will be passed into the method
       * @return true if the user can access the service method
       */
      canAccess?: (methodName: string, args: any[]) => boolean;
    };
    /** Don't await the service's execution, return a response to the client immediately */
    doNotAwait?: boolean;
    /** Don't await the service's execution, return a response to the client immediately (configured per method) */
    doNotAwaitMethod?: MethodAwaitConfig;
    /**
     * The methods whose arguments a person typed as a secret (configured per method). The executor
     * keeps such a method's arguments out of every log entry, at every level: not their contents,
     * and not their kinds or sizes. Its entries keep their envelope, and its answer is logged as
     * any answer is.
     */
    secretArgsMethod?: MethodSecretArgsConfig;
  };
  [prop: string]: SerializableFunction | NotFunction<any>;
}

const debouncerMap: { [key: string]: Debouncer } = {};
/** Retrieve an existing debouncer from the map or make a new one.
 * This allows the debouncer instance per method to remain the same across multiple service calls.
 */
function getOrCreateDebouncer(methodName: string, config: DebounceConfig): Debouncer {
  if (!debouncerMap[methodName]) {
    debouncerMap[methodName] = new Debouncer(config.waitTime, config.getDebounceKey);
  }
  return debouncerMap[methodName];
}

/**
 * Create a factory that creates an instance of the Service. The Service instance is a
 * ServiceClient wrapped in the interface's api.
 * @param serviceInterfaceQualifiedName the package-qualified name of the service interface (ie. service-package-name/MyService)
 * @param debouncer pass in either a single debouncer instance or method-specific debounce configurations
 * @param retry per method, how the client may retry it (`'read'` for a method that reads and answers;
 *   `{ idempotent: true }` for a write deduplicated on the server by the call's key;
 *   `{ redeliver: true }` for a method a second delivery does no harm to)
 * @param longRunning per method, `true` for a method that runs long: its calls are not ended by the
 *   limit an application sets for every call (see {@link ServiceLongRunningConfig})
 * @returns a function that creates a Service
 */
export const serviceFactory = <T extends Service>(
  serviceInterfaceQualifiedName: string,
  debouncer?: ServiceDebounceConfig<T>,
  retry?: ServiceRetryConfig<T>,
  longRunning?: ServiceLongRunningConfig<T>
): (() => T) => {
  // A declared method is never debounced (see ServiceClient.refuseDebouncedDeclaration): refused
  // here, at the consumer's module load, over the two configs — before any service is made.
  for (const methodName of Object.keys(retry ?? {}) as KeysWithoutService<T>[]) {
    const debounced =
      debouncer !== undefined &&
      (isInstanceOf(debouncer, Debouncer) || Boolean((debouncer as MethodDebounceConfig<T>)[methodName]));
    ServiceClient.refuseDebouncedDeclaration(
      `${serviceInterfaceQualifiedName}.${String(methodName)}`,
      debounced,
      retry?.[methodName]
    );
  }
  return () => {
    const service: any = {};
    const serviceInterface = SourceRepository.get().interface(serviceInterfaceQualifiedName);
    for (const method of serviceInterface.methods) {
      const servicePath = `/service/${serviceInterface.qualifiedName}/${method.name}`;
      const methodName = method.name as KeysWithoutService<T>;

      const methodRetry = retry?.[methodName];
      const methodLongRunning = longRunning?.[methodName];

      let methodDebouncer: Debouncer | undefined;
      if (debouncer) {
        if (isInstanceOf(debouncer, Debouncer)) {
          methodDebouncer = debouncer as Debouncer;
        } else if (methodName in debouncer) {
          const methodConfig = (debouncer as MethodDebounceConfig<T>)[methodName];
          if (methodConfig) {
            methodDebouncer = getOrCreateDebouncer(methodName as string, methodConfig);
          }
        }
      }

      const serviceClient = new ServiceClient(servicePath, method, methodDebouncer, methodRetry, methodLongRunning);
      service[methodName] = serviceClient.send.bind(serviceClient);
    }

    return service;
  };
};
