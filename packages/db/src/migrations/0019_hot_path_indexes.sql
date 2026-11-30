-- Hot-path covering/partial indexes and materialized deduplicated owner storage projection.
CREATE INDEX uploads_owner_active_idx ON uploads(owner_id, status, size) WHERE status IN ('pending', 'completing');
CREATE INDEX draft_comments_draft_created_idx ON draft_comments(draft_id, created_at);
CREATE INDEX entries_owner_largest_idx ON entries(owner_id, size DESC, path) WHERE kind = 'file';
CREATE INDEX recovery_owner_group_path_idx ON recovery(owner_id, group_id, path);
CREATE INDEX draft_sets_owner_created_idx ON draft_sets(owner_id, created_at DESC, id DESC);
CREATE INDEX pins_owner_expiry_key_idx ON object_pins(owner_id, expires_at, object_key);

CREATE TABLE resource_owner_objects (
  owner_id TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  refs INTEGER NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (owner_id, r2_key)
) WITHOUT ROWID;

CREATE TABLE resource_owner_storage (
  owner_id TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL
);

INSERT INTO resource_owner_objects (owner_id, r2_key, refs, size)
SELECT owner_id, r2_key, count(*), max(coalesce(size, 0))
FROM (
  SELECT owner_id, r2_key, size FROM entries WHERE kind = 'file' AND r2_key IS NOT NULL
  UNION ALL
  SELECT owner_id, r2_key, size FROM recovery WHERE kind = 'file' AND r2_key IS NOT NULL
)
GROUP BY owner_id, r2_key;

INSERT INTO resource_owner_storage (owner_id, bytes)
SELECT owner_id, coalesce(sum(size), 0)
FROM resource_owner_objects
WHERE refs > 0
GROUP BY owner_id;

CREATE TRIGGER resource_owner_obj_insert AFTER INSERT ON resource_owner_objects WHEN NEW.refs > 0 BEGIN
  INSERT INTO resource_owner_storage (owner_id, bytes) VALUES (NEW.owner_id, NEW.size)
  ON CONFLICT(owner_id) DO UPDATE SET bytes = bytes + NEW.size;
END;

CREATE TRIGGER resource_owner_obj_update AFTER UPDATE OF refs, size ON resource_owner_objects
WHEN (OLD.refs > 0) != (NEW.refs > 0) OR (NEW.refs > 0 AND NEW.size != OLD.size) BEGIN
  UPDATE resource_owner_storage
  SET bytes = bytes
    + (CASE WHEN NEW.refs > 0 THEN NEW.size ELSE 0 END)
    - (CASE WHEN OLD.refs > 0 THEN OLD.size ELSE 0 END)
  WHERE owner_id = NEW.owner_id;
END;

CREATE TRIGGER resource_owner_obj_delete AFTER DELETE ON resource_owner_objects WHEN OLD.refs > 0 BEGIN
  UPDATE resource_owner_storage SET bytes = bytes - OLD.size WHERE owner_id = OLD.owner_id;
END;

CREATE TRIGGER resource_entries_storage_insert AFTER INSERT ON entries WHEN NEW.kind = 'file' AND NEW.r2_key IS NOT NULL BEGIN
  INSERT INTO resource_owner_objects (owner_id, r2_key, refs, size)
  VALUES (NEW.owner_id, NEW.r2_key, 1, coalesce(NEW.size, 0))
  ON CONFLICT(owner_id, r2_key) DO UPDATE SET refs = refs + 1, size = max(size, excluded.size);
END;

CREATE TRIGGER resource_entries_storage_delete AFTER DELETE ON entries WHEN OLD.kind = 'file' AND OLD.r2_key IS NOT NULL BEGIN
  DELETE FROM resource_owner_objects WHERE owner_id = OLD.owner_id AND r2_key = OLD.r2_key AND refs <= 1;
  UPDATE resource_owner_objects SET refs = refs - 1 WHERE owner_id = OLD.owner_id AND r2_key = OLD.r2_key AND refs > 1;
END;

CREATE TRIGGER resource_entries_storage_update AFTER UPDATE OF owner_id, kind, r2_key, size ON entries BEGIN
  DELETE FROM resource_owner_objects
  WHERE OLD.kind = 'file' AND OLD.r2_key IS NOT NULL AND owner_id = OLD.owner_id AND r2_key = OLD.r2_key AND refs <= 1;
  UPDATE resource_owner_objects SET refs = refs - 1
  WHERE OLD.kind = 'file' AND OLD.r2_key IS NOT NULL AND owner_id = OLD.owner_id AND r2_key = OLD.r2_key AND refs > 1;
  INSERT INTO resource_owner_objects (owner_id, r2_key, refs, size)
  SELECT NEW.owner_id, NEW.r2_key, 1, coalesce(NEW.size, 0)
  WHERE NEW.kind = 'file' AND NEW.r2_key IS NOT NULL
  ON CONFLICT(owner_id, r2_key) DO UPDATE SET refs = refs + 1, size = max(size, excluded.size);
END;

CREATE TRIGGER resource_recovery_storage_insert AFTER INSERT ON recovery WHEN NEW.kind = 'file' AND NEW.r2_key IS NOT NULL BEGIN
  INSERT INTO resource_owner_objects (owner_id, r2_key, refs, size)
  VALUES (NEW.owner_id, NEW.r2_key, 1, coalesce(NEW.size, 0))
  ON CONFLICT(owner_id, r2_key) DO UPDATE SET refs = refs + 1, size = max(size, excluded.size);
END;

CREATE TRIGGER resource_recovery_storage_delete AFTER DELETE ON recovery WHEN OLD.kind = 'file' AND OLD.r2_key IS NOT NULL BEGIN
  DELETE FROM resource_owner_objects WHERE owner_id = OLD.owner_id AND r2_key = OLD.r2_key AND refs <= 1;
  UPDATE resource_owner_objects SET refs = refs - 1 WHERE owner_id = OLD.owner_id AND r2_key = OLD.r2_key AND refs > 1;
END;

CREATE TRIGGER resource_recovery_storage_update AFTER UPDATE OF owner_id, kind, r2_key, size ON recovery BEGIN
  DELETE FROM resource_owner_objects
  WHERE OLD.kind = 'file' AND OLD.r2_key IS NOT NULL AND owner_id = OLD.owner_id AND r2_key = OLD.r2_key AND refs <= 1;
  UPDATE resource_owner_objects SET refs = refs - 1
  WHERE OLD.kind = 'file' AND OLD.r2_key IS NOT NULL AND owner_id = OLD.owner_id AND r2_key = OLD.r2_key AND refs > 1;
  INSERT INTO resource_owner_objects (owner_id, r2_key, refs, size)
  SELECT NEW.owner_id, NEW.r2_key, 1, coalesce(NEW.size, 0)
  WHERE NEW.kind = 'file' AND NEW.r2_key IS NOT NULL
  ON CONFLICT(owner_id, r2_key) DO UPDATE SET refs = refs + 1, size = max(size, excluded.size);
END;

CREATE TRIGGER resource_owner_storage_user_delete AFTER DELETE ON user BEGIN
  DELETE FROM resource_owner_objects WHERE owner_id = OLD.id;
  DELETE FROM resource_owner_storage WHERE owner_id = OLD.id;
END;
