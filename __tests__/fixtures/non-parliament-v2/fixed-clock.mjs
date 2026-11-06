// Test-only preload: the subprocess sees the capture-time clock so dated receipts stay valid.
const NOW = Date.parse('2026-10-15T01:10:00Z');
Date.now = () => NOW;
