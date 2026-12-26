/** Application identity and the sole owned-session installation boundary. */
export type {
  ApplicationSelection,
  ApplicationSubmitOptions,
  ApplicationRevisionState,
  MaterializedApplicationOperation,
  ApplicationOperationInspection,
  ApplicationWaitOptions,
  ApplicationOperation,
  ApplicationOperations,
  ApplicationEvents,
  ApplicationView,
  ApplicationReadView,
  ApplicationChange,
  ApplicationChangeOptions,
  ApplicationStatus,
  ApplicationTopicUpdate,
  ApplicationBackend,
  ApplicationBackendInput,
  ApplicationBinding,
} from './application-types.d.mts';
import type {
  ApplicationBackend,
  ApplicationBackendInput,
  ApplicationBinding,
  ApplicationEvents,
  ApplicationSelection,
  ApplicationSubmitOptions,
} from './application-types.d.mts';

export class ApplicationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ApplicationError';
    this.code = code;
  }
}

const fail: (code: string, message: string) => never = (code, message) => {
  throw new ApplicationError(code, message);
};

export function applicationSelection(value: unknown): ApplicationSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('id' in value) ||
      typeof value.id !== 'string' || !/^[0-9a-f]{64}$/.test(value.id) || Object.keys(value).some(key => key !== 'id')) {
    fail('invalid_application', 'Application selection requires its stable 32-byte identity');
  }
  return Object.freeze({ id: (value as { id: string }).id });
}

export function createApplicationBinding(selection: ApplicationSelection, initial?: ApplicationBackendInput): ApplicationBinding {
  const selected = applicationSelection(selection);
  let backend: ApplicationBackend | undefined;
  let resolveReady!: (backend: ApplicationBackend) => void;
  const ready = new Promise<ApplicationBackend>(resolve => { resolveReady = resolve; });
  const install = (value: ApplicationBackendInput): void => {
    if (backend) fail('backend_already_selected', 'The application backend cannot change within a page history');
    if (!value || value.applicationId !== selected.id || typeof value.submit !== 'function' ||
        typeof value.readView !== 'function' || typeof value.changes !== 'function' || !value.status ||
        typeof value.onStatus !== 'function' || !value.operations ||
        (['get', 'retry', 'subscribe'] as const).some(key => typeof value.operations[key] !== 'function')) {
      fail('invalid_backend', 'Install the selected owned application session with durable submission and coherent local reads');
    }
    backend = value as ApplicationBackend;
    resolveReady(backend);
  };
  if (initial) install(initial);
  return Object.freeze({
    selection: selected,
    get available() { return !!backend; },
    get backend() {
      if (!backend) fail('backend_unavailable', "Install this page's selected application backend before accessing application data");
      return backend;
    },
    ready: () => ready,
    install,
  });
}

export function assertApplicationTopic(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/.test(value)) {
    fail('invalid_topic', 'Invalid application topic');
  }
  return value;
}

export function assertApplicationOperationId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(value)) {
    fail('invalid_operation_id', 'A stable operationId is required');
  }
  return value;
}

export function applicationFilter(topics?: readonly string[]): readonly string[] | null {
  if (topics === undefined) return null;
  if (!Array.isArray(topics) || topics.length > 128) fail('invalid_filter', 'topics must be a bounded list');
  return [...new Set(topics.map(assertApplicationTopic))].sort();
}

export function publishConversation(
  events: ApplicationEvents,
  message: { readonly messageId: string; readonly text: string; readonly inReplyTo?: string },
  options?: ApplicationSubmitOptions,
) {
  assertApplicationOperationId(message?.messageId);
  if (typeof message?.text !== 'string' || !message.text.trim() || message.text.length > 32_768) {
    fail('invalid_message', 'Conversation text must be nonempty and bounded');
  }
  if (message.inReplyTo !== undefined) assertApplicationOperationId(message.inReplyTo);
  return events.publish(
    'conversation',
    {
      type: 'message.posted',
      version: 1,
      messageId: message.messageId,
      text: message.text,
      ...(message.inReplyTo === undefined ? {} : { inReplyTo: message.inReplyTo }),
    },
    options,
  );
}
