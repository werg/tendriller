-- What no release reads any more. Removals took the place of opt-outs in 0061, and Page AI makes no images.
DROP TABLE mcp_page_opt_outs;
ALTER TABLE page_ai_configs DROP COLUMN default_image_model;
