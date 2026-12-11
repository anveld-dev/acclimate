-- A round queues its five proposal calls together and the worker runs them concurrently.
-- Screen and select stay at one open call per round.
DROP INDEX learning_optimizer_calls_one_open;
CREATE UNIQUE INDEX learning_optimizer_calls_one_open_review ON learning_optimizer_calls (round_id)
    WHERE status IN ('queued','running') AND kind <> 'propose';
