# {{PROJECT_NAME}} — Data Model

<!--
TEMPLATE — fill during project setup (Phase 0, right after docs/PRD.md). The visual a developer
reviews the schema from — present it to the user before moving on.

Write ONE Mermaid erDiagram of EVERY collection across every backend service:
  - Entity names exactly as in .doc/glossary.md.
  - Each field: type, name, and PK / FK / UK where it applies.
  - Every FK is an ObjectId holding the referenced document's `_id` — never a uuid, even across
    services (.rule/database-rules.md → Identity). `uuid` is UK on every entity: the external id.
  - Each relationship: real cardinality (||--o{ one-to-many, ||--|| one-to-one,
    }o--o{ many-to-many) and a short verb label.
Then the table below the diagram: which service owns each collection, and whether it's
soft-deleted or owned by a parent.

.rule/database-rules.md must match this diagram field for field. After setup, this file is kept
current by the Backend Agent: any task that adds/removes/renames a collection, field or
relationship updates it in the same change.

Example shape (replace entirely):

```mermaid
erDiagram
  user ||--o{ score : "has"
  user {
    ObjectId _id PK
    string uuid UK
    string nickname
  }
  score {
    ObjectId _id PK
    string uuid UK
    ObjectId userId FK
  }
```

Delete this comment block once filled.
-->

```mermaid
erDiagram
```

| Collection | Owning service | Soft-deleted | Parent |
|---|---|---|---|
