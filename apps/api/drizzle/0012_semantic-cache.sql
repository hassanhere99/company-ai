CREATE TABLE "semantic_cache" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope_key" text NOT NULL,
	"embedding" vector(768) NOT NULL,
	"embedding_model" text NOT NULL,
	"answer" text NOT NULL,
	"citations" jsonb NOT NULL,
	"model" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "semantic_cache_scope_idx" ON "semantic_cache" USING btree ("scope_key","expires_at");--> statement-breakpoint
CREATE INDEX "semantic_cache_expires_idx" ON "semantic_cache" USING btree ("expires_at");