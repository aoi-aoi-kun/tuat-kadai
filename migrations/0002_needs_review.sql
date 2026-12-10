-- 初回の取り込みで見つかった「締切の手がかりが無いフォーム」を、締切一覧とは別の「要確認」に分ける
ALTER TABLE tasks ADD COLUMN needs_review INTEGER NOT NULL DEFAULT 0;
