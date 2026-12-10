CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"user_sub" text NOT NULL,
	"user_roles" text[] DEFAULT '{}'::text[] NOT NULL,
	"tool" text NOT NULL,
	"args" jsonb NOT NULL,
	"decision" text NOT NULL,
	"decided_by" text NOT NULL,
	"reason" text,
	"request_id" text NOT NULL,
	CONSTRAINT "audit_log_decision_check" CHECK ("audit_log"."decision" in ('allowed', 'denied', 'error')),
	CONSTRAINT "audit_log_decided_by_check" CHECK ("audit_log"."decided_by" in ('api', 'server'))
);
--> statement-breakpoint
CREATE INDEX "audit_log_user_at_idx" ON "audit_log" USING btree ("user_sub","at");--> statement-breakpoint
CREATE INDEX "audit_log_tool_at_idx" ON "audit_log" USING btree ("tool","at");