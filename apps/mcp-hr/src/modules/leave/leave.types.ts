import type { LeaveType } from '@company-ai/contracts';

export type Balances = Record<LeaveType, number>;

export interface LeaveRequest {
  id: string;
  employeeEmail: string;
  type: LeaveType;
  startDate: string;
  endDate: string;
  days: number;
  reason: string;
  status: string;
}

export interface AppliedLeave {
  request: LeaveRequest;
  /** Days left of this leave type after the request. */
  remainingDays: number;
  /** True when this key had been used before: nothing new was written. */
  replayed: boolean;
}
