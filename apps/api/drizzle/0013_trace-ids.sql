ALTER TABLE "audit_log" ADD COLUMN "trace_id" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "model" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "route" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "trace_id" text;--> statement-breakpoint
ALTER TABLE "llm_calls" ADD COLUMN "trace_id" text;--> statement-breakpoint
CREATE INDEX "audit_log_trace_id_idx" ON "audit_log" USING btree ("trace_id");--> statement-breakpoint
CREATE INDEX "messages_trace_id_idx" ON "messages" USING btree ("trace_id");--> statement-breakpoint
CREATE INDEX "llm_calls_trace_id_idx" ON "llm_calls" USING btree ("trace_id");