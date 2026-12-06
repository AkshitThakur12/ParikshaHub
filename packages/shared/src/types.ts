export type Role =
  | 'CANDIDATE'
  | 'BOARD_CHAIRMAN'
  | 'CONTROLLER_OF_EXAMS'
  | 'FINANCE_OFFICER'
  | 'SCAN_HUB_OPERATOR'
  | 'HUMAN_REVIEWER'
  | 'RECRUITING_DEPARTMENT'
  | 'HELPDESK';

export type PaymentKind = 'EXAM_FEE' | 'OBJECTION_FEE' | 'OBJECTION_REFUND';
export type PaymentStatus =
  | 'INITIATED'
  | 'PENDING'
  | 'CAPTURED'
  | 'FAILED'
  | 'REFUNDED'
  | 'WAIVED';

export type AdmitCardStatus =
  | 'QUEUED'
  | 'GENERATING'
  | 'READY'
  | 'SUPERSEDED'
  | 'REVOKED';

export type SheetStatus =
  | 'UPLOADED'
  | 'QUARANTINED'
  | 'HUMAN_REVIEW'
  | 'ABSENT_CONFLICT'
  | 'SCORED';

export type ObjectionStatus = 'SUBMITTED' | 'ACCEPTED' | 'REJECTED';

export type NotificationChannel = 'SMS' | 'WHATSAPP';
export type NotificationStatus =
  | 'QUEUED'
  | 'SENT'
  | 'DELIVERED'
  | 'FAILED'
  | 'FALLBACK_TRIGGERED';

export interface EventEnvelope<T = Record<string, unknown>> {
  eventId: string;
  eventType: string;
  schemaVersion: number;
  correlationId: string;
  causationId?: string;
  occurredAt: string;
  payload: T;
}

export interface ResultPublishedV1 {
  revision: number;
  candidateId: string;
  shiftId: string;
  rawScore: string;
  normalisedScore: string;
  rank: number;
  selectedDepartment?: string | null;
}

export interface ResultPublishedV2 extends ResultPublishedV1 {
  tieBreakerMetadata: {
    wrongAnswers: number;
    dateOfBirth: string;
    tieBrokenAtLevel: 'SCORE' | 'WRONG_ANSWERS' | 'DOB' | 'CANDIDATE_ID';
  };
}

export interface AnswerKeyQuestionSpec {
  questionNo: number;
  type: 'SINGLE' | 'MULTI' | 'DROPPED';
  validOptions: string[];
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

