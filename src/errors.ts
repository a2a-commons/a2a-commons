export type Reason =
  | 'not_found'
  | 'not_allowed'
  | 'invalid'
  | 'ended'
  | 'taken'
  | 'not_taken'
  | 'unsupported_type'
  | 'too_large'
  | 'too_many'
  | 'conflict'
  | 'changed';

export class Refusal extends Error {
  readonly reason: Reason;
  constructor(reason: Reason, message: string) {
    super(message);
    this.name = 'Refusal';
    this.reason = reason;
  }
}
