CREATE TABLE "branding_assets" (
	"kind" text PRIMARY KEY NOT NULL,
	"content_type" text NOT NULL,
	"data" "bytea" NOT NULL,
	"byte_size" integer NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"sha256" text NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "branding_assets_kind_ck" CHECK ("branding_assets"."kind" IN ('logo', 'logo_dark', 'icon')),
	CONSTRAINT "branding_assets_type_ck" CHECK ("branding_assets"."content_type" = 'image/png'),
	CONSTRAINT "branding_assets_size_ck" CHECK ("branding_assets"."byte_size" > 0 AND "branding_assets"."byte_size" <= 1048576),
	CONSTRAINT "branding_assets_dims_ck" CHECK ("branding_assets"."width" BETWEEN 1 AND 2048 AND "branding_assets"."height" BETWEEN 1 AND 2048)
);
