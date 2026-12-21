/** FamilySearch said no, or could not be reached. `remedy` is the half a model should act on. */
export class FamilySearchApiError extends Error {
  override readonly name: string = "FamilySearchApiError";
  readonly status: number;
  readonly remedy: string | undefined;
  readonly errors: unknown;

  constructor(message: string, opts: { status: number; remedy?: string; errors?: unknown }) {
    super(message);
    this.status = opts.status;
    this.remedy = opts.remedy;
    this.errors = opts.errors;
  }
}

export const SIGN_IN_REMEDY =
  "Call familysearch_auth_login: it opens FamilySearch's sign-in page in the browser. " +
  "A session ends after 60 minutes unused, or 24 hours.";

/** No session, or FamilySearch no longer accepts it. */
export class NotSignedInError extends FamilySearchApiError {
  override readonly name: string = "NotSignedInError";
  constructor(message = "Not signed in to FamilySearch.") {
    super(message, { status: 401, remedy: SIGN_IN_REMEDY });
  }
}
