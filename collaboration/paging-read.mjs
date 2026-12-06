export { COLLABORATION_CURSOR_BYTES } from './program.mjs';

// Captured readers and named SDK queries invoke the same pinned projection.
export const readCollaborationTasks = (view, input = {}) => view.query('collab', { query: 'collab.tasks', arguments: input });
export const readCollaborationResults = (view, input = {}) => view.query('collab', { query: 'collab.results', arguments: input });
export const readCollaborationMessages = (view, input = {}) => view.query('collab', { query: 'collab.messages', arguments: input });
export const readCollaborationThread = (view, input = {}) => view.query('collab', { query: 'collab.thread', arguments: input });
export const readCollaborationTask = (view, taskId) => view.query('collab', { query: 'collab.task', arguments: { taskId } });
export const readCollaborationSnapshot = (view, _input) => view.query('collab', { query: 'collab.snapshot', arguments: null });
