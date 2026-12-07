export type UserRole = "PATIENT" | "DOCTOR" | "ADMIN";

export type ApprovalStatus =
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "SUSPENDED"
  | "REJECTED"
  | "ACTIVE";
export type DoctorApprovalStatus =
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "SUSPENDED"
  | "REJECTED";

export type AppointmentStatus =
  | "PENDING"
  | "CONFIRMED"
  | "REJECTED"
  | "CANCELLED"
  | "COMPLETED";

export type PaymentStatus =
  | "UNPAID"
  | "ORDER_CREATED"
  | "AUTHORIZED"
  | "PAID"
  | "FAILED"
  | "REFUND_PENDING"
  | "PARTIALLY_REFUNDED"
  | "REFUNDED";

export type SlotStatus = "AVAILABLE" | "BOOKED" | "BLOCKED";

export type ReportStatus =
  | "PENDING_UPLOAD"
  | "CONFIRMING"
  | "CONFIRMED"
  | "EXPIRED"
  | "REJECTED_CONTENT";

export type AllowedReportMimeType = "application/pdf" | "image/jpeg" | "image/png";

export type ApiErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "PAYLOAD_TOO_LARGE"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "TOO_MANY_REQUESTS"
  | "INTERNAL_ERROR"
  | "NETWORK_ERROR"
  | "TIMEOUT";

export interface ApiErrorEnvelope {
  error: {
    code: ApiErrorCode;
    message: string;
    details?: Record<string, unknown>;
    requestId?: string;
  };
}

export interface AccountRestrictionInfo {
  reason: "ACCOUNT_SUSPENDED" | "DOCTOR_PENDING_APPROVAL" | "DOCTOR_REJECTED";
  approvalStatus: "SUSPENDED" | "PENDING_APPROVAL" | "REJECTED";
  message: string;
}

export interface RegisterRequest {
  name: string;
  email: string;
}

export interface DoctorRegisterRequest {
  name: string;
  email: string;
  specialty: string;
  qualifications: string;
  experienceYears: number;
  consultationFeeInr: number;
}

export interface RegisterResponse {
  status: "CONFIRMATION_REQUIRED";
  email: string;
  message: string;
}

export interface ConfirmRegistrationRequest {
  email: string;
  code: string;
}

export type ConfirmRegistrationResponse =
  | {
      confirmed: true;
      role: "PATIENT";
      nextStep: "LOGIN_WITH_OTP";
    }
  | {
      confirmed: true;
      role: "DOCTOR";
      approvalStatus: "PENDING_APPROVAL";
      nextStep: "ADMIN_APPROVAL_REQUIRED";
    };

export interface ResendRegistrationRequest {
  email: string;
}

export interface ResendRegistrationResponse {
  cooldownSeconds: number;
  message: string;
}

export interface OtpRequestPayload {
  email: string;
}

export interface OtpRequestResponse {
  challengeId: string;
  expiresInSeconds: number;
  cooldownSeconds: number;
  message: string;
}

export interface OtpVerifyPayload {
  challengeId: string;
  email: string;
  otp: string;
}

export interface LoginUserSnapshot {
  userId: string;
  email: string;
  name: string;
  role: UserRole;
  doctorId?: string;
}

export interface OtpVerifyResponse {
  accessToken: string;
  idToken: string;
  refreshToken: string;
  expiresIn: number;
  user: LoginUserSnapshot;
}

export interface RefreshSessionRequest {
  refreshToken: string;
}

export interface RefreshSessionResponse {
  accessToken: string;
  idToken: string;
  expiresIn: number;
}

export interface AuthoritativeUserProfile {
  userId: string;
  email: string;
  name: string;
  role: UserRole;
  emailVerified: boolean;
  approvalStatus: ApprovalStatus;
  doctorId?: string;
}

export interface DoctorProfileView {
  doctorId: string;
  userId: string;
  name: string;
  email: string;
  specialty: string;
  qualifications: string;
  experienceYears: number;
  consultationFeeInr: number;
  approvalStatus: DoctorApprovalStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface DoctorsListResponse {
  items: DoctorProfileView[];
  nextCursor?: string;
}

export interface DoctorSlotView {
  slotId: string;
  doctorId: string;
  date: string;
  startTime: string;
  endTime: string;
  startMinutes: number;
  endMinutes: number;
  durationMinutes: number;
  timezone: string;
  status: SlotStatus;
  appointmentId?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface DoctorSlotsResponse {
  doctorId: string;
  date: string;
  timezone: string;
  slots: DoctorSlotView[];
}

export interface CreateDoctorByAdminInput {
  name: string;
  email: string;
  specialty: string;
  qualifications: string;
  experienceYears: number;
  consultationFeeInr: number;
}

export interface UpdateDoctorProfileInput {
  name: string;
  specialty: string;
  qualifications: string;
  experienceYears: number;
  consultationFeeInr: number;
}

export interface DoctorAuthorizedPatientView {
  patientId: string;
  patientName: string;
  appointmentCount: number;
  latestAppointmentId: string;
  latestAppointmentDate: string;
  latestStartTime: string;
  latestStatus: AppointmentStatus;
}

export interface DoctorAuthorizedPatientsResponse {
  items: DoctorAuthorizedPatientView[];
  nextCursor?: string;
  hasMore: boolean;
}

export interface AdminUserSummaryView {
  userId: string;
  name: string;
  email: string;
  role: UserRole;
  status: "UNCONFIRMED" | "CONFIRMED";
  emailVerified: boolean;
  approvalStatus: ApprovalStatus;
  doctorId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AdminUsersListResponse {
  items: AdminUserSummaryView[];
  nextCursor?: string;
  hasMore: boolean;
}

export interface UpdateUserRoleInput {
  role: UserRole;
  reason?: string;
  doctorProfile?: {
    specialty: string;
    qualifications: string;
    experienceYears: number;
    consultationFeeInr: number;
  };
}

export interface SystemConfigView {
  configId: "SYSTEM";
  clinicName: string;
  patientSelfRegistrationEnabled: boolean;
  doctorSelfRegistrationEnabled: boolean;
  defaultConsultationFeeInr: number;
  maxSlotDurationMinutes: number;
  maintenanceBanner: string;
  version: number;
  updatedAt: string;
  updatedByUserId?: string;
}

export interface UpdateSystemConfigInput {
  clinicName: string;
  patientSelfRegistrationEnabled: boolean;
  doctorSelfRegistrationEnabled: boolean;
  defaultConsultationFeeInr: number;
  maxSlotDurationMinutes: number;
  maintenanceBanner: string;
  expectedVersion?: number;
}

export interface AppointmentView {
  appointmentId: string;
  patientId: string;
  patientName: string;
  doctorId: string;
  doctorName: string;
  specialty: string;
  date: string;
  startTime: string;
  endTime: string;
  reason?: string;
  status: AppointmentStatus;
  paymentStatus: PaymentStatus;
  consultationFeeInr?: number;
  version?: number;
  statusReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AppointmentsListResponse {
  items: AppointmentView[];
  nextCursor?: string;
  hasMore: boolean;
  pageBudgetExhausted: boolean;
}

export interface BookAppointmentInput {
  doctorId: string;
  date: string;
  startTime: string;
  reason: string;
}

export interface BookAppointmentResponse {
  appointment: AppointmentView;
  replayed: boolean;
}

export interface SanitizedReportView {
  reportId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  fileName: string;
  contentType: AllowedReportMimeType;
  declaredSizeBytes: number;
  actualSizeBytes?: number;
  status: ReportStatus;
  expiresAt: number;
  confirmedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReportUploadUrlResponse {
  report: SanitizedReportView;
  uploadUrl: string;
  expiresInSeconds: number;
  requiredHeaders: Record<string, string>;
}

export interface ReportConfirmResponse {
  report: SanitizedReportView;
  idempotent: boolean;
}

export interface ReportsListResponse {
  items: SanitizedReportView[];
  nextCursor?: string;
}

export interface ReportDownloadUrlResponse {
  report: SanitizedReportView;
  downloadUrl: string;
  expiresInSeconds: number;
}

export interface MedicineItem {
  name: string;
  dosage: string;
  frequency: string;
  duration: string;
  instructions?: string;
}

export interface PrescriptionView {
  prescriptionId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  currentVersion: number;
  status: "ACTIVE";
  prescribedDate: string;
  medicines: MedicineItem[];
  diagnosisSummary?: string;
  clinicalNotes?: string;
  followUpDate?: string;
  referencedReportIds?: string[];
  createdByDoctorId: string;
  lastAmendedByDoctorId?: string;
  amendmentReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PrescriptionVersionView {
  version: number;
  prescriptionId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  prescribedDate: string;
  medicines: MedicineItem[];
  diagnosisSummary?: string;
  clinicalNotes?: string;
  followUpDate?: string;
  referencedReportIds?: string[];
  authorDoctorId: string;
  amendmentReason?: string;
  createdAt: string;
}

export interface AdminPrescriptionMetadataView {
  prescriptionId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  currentVersion: number;
  status: "ACTIVE";
  prescribedDate: string;
  medicineCount: number;
  createdByDoctorId: string;
  lastAmendedByDoctorId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentOrderView {
  appointmentId: string;
  orderGeneration: number;
  razorpayOrderId?: string;
  receipt: string;
  amountPaise: number;
  currency: "INR";
  orderStatus: "CREATING" | "CREATED" | "CAPTURED" | "EXPIRED" | "RECOVERY_EXHAUSTED";
  appointmentPaymentStatus: PaymentStatus;
  capturedAmountPaise: number;
  refundedAmountPaise: number;
  pendingRefundAmountPaise: number;
  refundRecommended?: boolean;
  attemptCount: number;
  orderExpiresAt?: number;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentAttemptView {
  attemptId: string;
  appointmentId: string;
  razorpayOrderId: string;
  razorpayPaymentId?: string;
  amountPaise: number;
  currency: "INR";
  status: "AUTHORIZED" | "CAPTURED" | "FAILED";
  source: string;
  failureCode?: string;
  failureDescription?: string;
  failureSource?: string;
  duplicateCaptureNeedsRefund?: boolean;
  createdAt: string;
  capturedAt?: string;
  failedAt?: string;
}

export interface RefundView {
  refundId: string;
  appointmentId: string;
  razorpayPaymentId: string;
  razorpayRefundId?: string;
  amountPaise: number;
  currency: "INR";
  reason: string;
  status: "INITIATED" | "PENDING" | "PROCESSED" | "FAILED";
  exhausted?: boolean;
  failureReason?: string;
  createdAt: string;
  processedAt?: string;
}

export interface RazorpayCheckoutPayload {
  keyId: string;
  orderId: string;
  amountPaise: number;
  currency: "INR";
  receipt: string;
  appointmentId: string;
}

export interface CreatePaymentOrderResponse {
  paymentOrder: PaymentOrderView;
  checkout: RazorpayCheckoutPayload;
  reusedOrder: boolean;
  replayed?: boolean;
}

export interface VerifyPaymentResponse {
  paymentOrder: PaymentOrderView;
  appointmentPaymentStatus: PaymentStatus;
  alreadyPaid: boolean;
}

export interface AppointmentPaymentsResponse {
  order: PaymentOrderView | null;
  attempts: PaymentAttemptView[];
  refunds: RefundView[];
  nextCursor?: string;
  hasMore: boolean;
}

export interface AdminPaymentsListResponse {
  items: Array<PaymentAttemptView | RefundView>;
  nextCursor?: string;
  hasMore: boolean;
  pageBudgetExhausted: boolean;
}

export interface DailyChartPoint {
  date: string;
  bookedCount: number;
}

export interface AdminDashboardChartsResponse {
  timezone: string;
  days: number;
  startDate: string;
  endDate: string;
  dailyCounts: DailyChartPoint[];
  upcomingDailyCounts: DailyChartPoint[];
  statusCounts: Record<AppointmentStatus, number>;
  totalBookedInRange: number;
  totalUpcomingBookedInRange: number;
  totalStatusAppointments: number;
  serverTime: string;
}

export interface SanitizedAuditLogView {
  auditId: string;
  actorId: string;
  actorRole: UserRole | "SYSTEM";
  action: string;
  entityType: string;
  entityId: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  ipAddress?: string;
  requestId: string;
  createdAt: string;
}

export interface AuditLogsListResponse {
  items: SanitizedAuditLogView[];
  nextCursor?: string;
  hasMore: boolean;
}

export type NotificationCategory =
  | "APPOINTMENT"
  | "REPORT"
  | "PRESCRIPTION"
  | "PAYMENT"
  | "SYSTEM";

export interface SanitizedNotificationView {
  notificationId: string;
  category: NotificationCategory;
  eventType: string;
  title: string;
  message: string;
  entityType: "APPOINTMENT" | "REPORT" | "PRESCRIPTION" | "PAYMENT" | "DOCTOR";
  entityId: string;
  appointmentId?: string;
  isRead: boolean;
  readAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationsListResponse {
  items: SanitizedNotificationView[];
  unreadCount: number;
  nextCursor?: string;
  hasMore: boolean;
  pageBudgetExhausted: boolean;
  serverTime: string;
}

export interface UnreadCountResponse {
  unreadCount: number;
  lastNotificationAt?: string;
  serverTime: string;
}

export interface MutateNotificationResponse {
  notification: SanitizedNotificationView;
  unreadCount: number;
  alreadyInState: boolean;
  replayed: boolean;
}

export interface MarkAllReadResponse {
  updatedCount: number;
  unreadCount: number;
  hasMore: boolean;
}

export interface WsTicketResponse {
  ticket: string;
  expiresInSeconds: number;
  wsEndpoint: string;
}

export type WsConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "fallback_polling";

export interface WsEntityEvent {
  entityType: "APPOINTMENT" | "REPORT" | "PRESCRIPTION" | "PAYMENT" | "DOCTOR";
  entityId: string;
  appointmentId?: string;
  appointmentStatus?: AppointmentStatus;
  paymentStatus?: PaymentStatus;
  prescriptionVersion?: number;
}

export interface WsNotificationCreatedFrame {
  type: "notification.created";
  notification: SanitizedNotificationView;
  unreadCount: number;
  entityEvent: WsEntityEvent;
  serverTime: string;
}

export interface WsEntityUpdatedFrame {
  type: "entity.updated";
  eventType: string;
  entityEvent: WsEntityEvent;
  serverTime: string;
}

export interface WsPongFrame {
  type: "pong";
  serverTime: string;
}

export type WsInboundFrame =
  | WsNotificationCreatedFrame
  | WsEntityUpdatedFrame
  | WsPongFrame;
