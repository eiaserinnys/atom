-- Include every non-check column, so mixed edits still count. Extend this list
-- when adding card fields that should advance the edit time.
DROP TRIGGER IF EXISTS cards_updated_at ON cards;

CREATE TRIGGER cards_updated_at BEFORE UPDATE OF
  id, card_type, title, content, "references", tags, card_timestamp, content_timestamp,
  source_type, source_ref, source_snapshot, version, updated_at, created_by, updated_by,
  created_by_user_id, created_by_key_id, updated_by_user_id, updated_by_key_id, fts_vector
ON cards
FOR EACH ROW EXECUTE FUNCTION update_updated_at();
