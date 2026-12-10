CREATE TABLE "kb_state" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"generation" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "kb_state_single_row" CHECK ("kb_state"."id" = 1)
);
