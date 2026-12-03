-- lab-ontology #123: two Asia/Shanghai calendar days on NetworkDeviceBoardKPI.
-- Run with UTC timestamp literal interpretation. Buckets 0 and 1 are December 2 and 3, 2026.
SELECT
    CASE WHEN ts < TIMESTAMP '2026-12-02 16:00:00' THEN 0 ELSE 1 END AS bucket,
    COUNT(*) AS sample_count,
    AVG(cpuUsage) AS cpu_avg
FROM NetworkDeviceBoardKPI
WHERE ts >= TIMESTAMP '2026-12-01 16:00:00'
  AND ts < TIMESTAMP '2026-12-03 16:00:00'
GROUP BY CASE WHEN ts < TIMESTAMP '2026-12-02 16:00:00' THEN 0 ELSE 1 END
ORDER BY bucket;
