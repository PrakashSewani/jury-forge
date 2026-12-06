-- Up Migration
--
-- The head commit a session's current generation is for (WP 1-39; agentic-review-sessions §1: "a generation per
-- head SHA"). Expand-only and nullable: a session made before this column has none, and the first push after
-- it simply records one. A push that names the head already recorded is a redelivery and moves nothing, which is
-- what makes handling a `synchronize` event safe to repeat.

alter table pr_sessions add column head_sha text;

-- Down Migration

alter table pr_sessions drop column head_sha;
