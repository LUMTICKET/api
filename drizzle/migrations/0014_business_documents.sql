-- Uploaded business verification documents.
CREATE TABLE IF NOT EXISTS "business_documents" (
  "id" serial PRIMARY KEY,
  "business_profile_id" integer NOT NULL REFERENCES "business_profiles"("id") ON DELETE CASCADE,
  "doc_type" varchar(60) NOT NULL,
  "title" varchar(255) NOT NULL,
  "file_name" varchar(255),
  "mime_type" varchar(100) NOT NULL,
  "size_bytes" integer DEFAULT 0 NOT NULL,
  "data_url" text NOT NULL,
  "status" varchar(20) DEFAULT 'pending' NOT NULL,
  "uploaded_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "business_documents_profile_idx" ON "business_documents" ("business_profile_id");
INSERT INTO "business_types" ("name", "slug", "description")
VALUES ('Courier / Parcel Service', 'courier', 'Parcel collection, delivery and tracking')
ON CONFLICT DO NOTHING;
