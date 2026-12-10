CREATE TABLE "hr"."employees" (
	"email" text PRIMARY KEY NOT NULL,
	"full_name" text NOT NULL,
	"title" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hr"."leave_balances" (
	"employee_email" text NOT NULL,
	"type" text NOT NULL,
	"remaining_days" integer NOT NULL,
	CONSTRAINT "leave_balances_employee_email_type_pk" PRIMARY KEY("employee_email","type"),
	CONSTRAINT "leave_balances_non_negative" CHECK ("hr"."leave_balances"."remaining_days" >= 0)
);
--> statement-breakpoint
CREATE TABLE "hr"."leave_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_email" text NOT NULL,
	"type" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"days" integer NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"idempotency_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leave_requests_idempotency_key_uq" UNIQUE("employee_email","idempotency_key"),
	CONSTRAINT "leave_requests_dates_ordered" CHECK ("hr"."leave_requests"."end_date" >= "hr"."leave_requests"."start_date"),
	CONSTRAINT "leave_requests_days_positive" CHECK ("hr"."leave_requests"."days" > 0)
);
--> statement-breakpoint
CREATE TABLE "hr"."salaries" (
	"employee_email" text PRIMARY KEY NOT NULL,
	"monthly_amount" integer NOT NULL,
	"currency" text DEFAULT 'PKR' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "salaries_positive" CHECK ("hr"."salaries"."monthly_amount" > 0)
);
