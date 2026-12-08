import { applicationSelection, type ApplicationSelection } from '../../contract/application.mjs';
import { HttpError } from './http';
import type { Tendril } from './tendril';

/** Page storage holds identity only. Application state belongs to the page log. */
export function selectedApplication(t: Tendril): ApplicationSelection {
  const value = t.db.get('application', null);
  if (value === null) throw new HttpError(503, 'application_identity_missing');
  return applicationSelection(value);
}
