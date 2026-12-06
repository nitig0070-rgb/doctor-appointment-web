export type UserRole = "PATIENT" | "DOCTOR" | "ADMIN";

export type ApprovalStatus = "PENDING_APPROVAL" | "APPROVED" | "SUSPENDED" | "ACTIVE";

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

export interface RegisterRequest {
  name: string;
  email: string;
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

export interface ConfirmRegistrationResponse {
  confirmed: true;
  role: "PATIENT";
  nextStep: "LOGIN_WITH_OTP";
}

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

export interface WsTicketResponse {
  ticket: string;
  expiresInSeconds: number;
  wsEndpoint: string;
}
