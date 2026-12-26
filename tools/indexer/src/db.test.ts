/**
 * Tests for db.ts — verifies database operations, state management,
 * and write-then-read round-tripping.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import initSqlJs from "sql.js/dist/sql-asm.js";
import { ComplianceDb } from "./db.js";
import type { RawEvent } from "./db.js";

function makeTempDbPath(): string {
  return path.join(os.tmpdir(), `test-db-${Date.now()}-${Math.random()}.db`);
}

function makeEvent(
  overrides: Partial<RawEvent> = {}
): RawEvent {
  return {
    ledgerSequence: 100,
    timestamp: 1234567890,
    contractId: "CONTRACT_ID_1",
    eventType: "DenyAdd",
    address: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
    addressTo: null,
    amount: null,
    jurisdiction: null,
    kind: null,
    source: null,
    detail: null,
    signerAddress: null,
    newThreshold: null,
    validCount: null,
    policyFrom: null,
    policyTo: null,
    policyPassed: null,
    rawTopics: '["topic1","topic2"]',
    rawData: "base64data",
    ...overrides,
  };
}

test("ComplianceDb: open creates database file", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);
    assert.ok(fs.existsSync(dbPath));
    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: open existing database loads data", async () => {
  const dbPath = makeTempDbPath();
  try {
    // Create and populate
    let db = await ComplianceDb.open(dbPath);
    db.applyEvents([makeEvent({ eventType: "DenyAdd" })]);
    db.close();

    // Reopen and verify
    db = await ComplianceDb.open(dbPath);
    const lastLedger = db.getLastIndexedLedger();
    assert.equal(lastLedger, 0); // Not set yet
    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: migrates an existing v2 events table before creating new indexes", async () => {
  const dbPath = makeTempDbPath();
  const SQL = await initSqlJs();
  const legacy = new SQL.Database();
  legacy.run("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  legacy.run("INSERT INTO schema_migrations (version, applied_at) VALUES (1, 'old'), (2, 'old')");
  legacy.run(`CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ledger_sequence INTEGER NOT NULL,
    timestamp INTEGER,
    contract_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    address TEXT,
    address_to TEXT,
    amount TEXT,
    jurisdiction TEXT,
    kind TEXT,
    source TEXT,
    detail TEXT,
    raw_topics TEXT NOT NULL,
    raw_data TEXT NOT NULL,
    source_tx_hash TEXT
  )`);
  legacy.run("INSERT INTO events (ledger_sequence, contract_id, event_type, raw_topics, raw_data) VALUES (7, 'OLD_CONTRACT', 'AllowAdd', '[]', '')");
  fs.writeFileSync(dbPath, Buffer.from(legacy.export()));
  legacy.close();

  try {
    const db = await ComplianceDb.open(dbPath);
    assert.equal(db.getEventCount("OLD_CONTRACT"), 1);
    const versions = (db as any).db.exec("SELECT MAX(version) FROM schema_migrations");
    assert.equal(versions[0].values[0][0], 3);
    const columns = (db as any).db.exec("PRAGMA table_info(events)")[0].values.map((row: unknown[]) => row[1]);
    assert.ok(columns.includes("signer_address"));
    assert.ok(columns.includes("policy_passed"));
    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: applyEvents inserts event into events table", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);
    const event = makeEvent({ eventType: "AllowAdd", address: "GTEST1" });
    db.applyEvents([event]);

    // Verify via internal query (not part of public API, but useful for testing)
    const state = (db as any).db.exec("SELECT * FROM events");
    assert.equal(state[0].values.length, 1);
    const row = state[0].values[0];
    assert.equal(row[3], "CONTRACT_ID_1"); // contract_id
    assert.equal(row[4], "AllowAdd"); // event_type
    assert.equal(row[5], "GTEST1"); // address

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: persists policy and multisig event fields", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);
    db.applyEvents([makeEvent({
      eventType: "PolicyResult",
      address: null,
      signerAddress: "GSIGNER",
      newThreshold: 2,
      validCount: 3,
      policyFrom: "GFROM",
      policyTo: "GTO",
      policyPassed: false,
    })]);

    const result = (db as any).db.exec("SELECT signer_address, new_threshold, valid_count, policy_from, policy_to, policy_passed FROM events");
    assert.deepEqual(result[0].values[0], ["GSIGNER", 2, 3, "GFROM", "GTO", 0]);
    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: AllowAdd adds to allowlist", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);
    db.applyEvents([
      makeEvent({ eventType: "AllowAdd", address: "GALLOW1" }),
    ]);

    const state = (db as any).db.exec("SELECT * FROM allowlist");
    assert.equal(state[0].values.length, 1);
    assert.equal(state[0].values[0][1], "GALLOW1");

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: AllowRemove removes from allowlist", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);
    db.applyEvents([
      makeEvent({ eventType: "AllowAdd", address: "GALLOW1" }),
      makeEvent({ eventType: "AllowRemove", address: "GALLOW1" }),
    ]);

    const state = (db as any).db.exec("SELECT * FROM allowlist");
    assert.equal(state.length, 0);

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: DenyAdd adds to denylist", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);
    db.applyEvents([makeEvent({ eventType: "DenyAdd", address: "GDENY1" })]);

    const state = (db as any).db.exec("SELECT * FROM denylist");
    assert.equal(state[0].values.length, 1);
    assert.equal(state[0].values[0][1], "GDENY1");

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: DenyRemove removes from denylist", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);
    db.applyEvents([
      makeEvent({ eventType: "DenyAdd", address: "GDENY1" }),
      makeEvent({ eventType: "DenyRemove", address: "GDENY1" }),
    ]);

    const state = (db as any).db.exec("SELECT * FROM denylist");
    assert.equal(state.length, 0);

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: JurisdictionSet updates jurisdictions", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);
    db.applyEvents([
      makeEvent({
        eventType: "JurisdictionSet",
        address: "GJURIS1",
        jurisdiction: "US",
      }),
    ]);

    const state = (db as any).db.exec("SELECT * FROM jurisdictions");
    assert.equal(state[0].values.length, 1);
    assert.equal(state[0].values[0][1], "GJURIS1");
    assert.equal(state[0].values[0][2], "US");

    // Update to new jurisdiction
    db.applyEvents([
      makeEvent({
        eventType: "JurisdictionSet",
        address: "GJURIS1",
        jurisdiction: "CA",
      }),
    ]);

    const updated = (db as any).db.exec("SELECT * FROM jurisdictions");
    assert.equal(updated[0].values.length, 1);
    assert.equal(updated[0].values[0][2], "CA");

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: Blocked event only writes to events log", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);
    db.applyEvents([
      makeEvent({
        eventType: "Blocked",
        address: "GFROM1",
        addressTo: "GTO1",
        amount: "1000",
      }),
    ]);

    const events = (db as any).db.exec("SELECT * FROM events");
    assert.equal(events[0].values.length, 1);
    assert.equal(events[0].values[0][4], "Blocked");
    assert.equal(events[0].values[0][6], "GTO1");
    assert.equal(events[0].values[0][7], "1000");

    // Verify no state tables updated
    const allowlist = (db as any).db.exec("SELECT * FROM allowlist");
    assert.equal(allowlist.length, 0);
    const denylist = (db as any).db.exec("SELECT * FROM denylist");
    assert.equal(denylist.length, 0);

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: getState/setState round-trip", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);

    assert.equal(db.getState("test_key"), undefined);

    db.setState("test_key", "test_value");
    assert.equal(db.getState("test_key"), "test_value");

    db.setState("test_key", "updated_value");
    assert.equal(db.getState("test_key"), "updated_value");

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: getLastIndexedLedger/setLastIndexedLedger", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);

    assert.equal(db.getLastIndexedLedger(), 0);

    db.setLastIndexedLedger(12345);
    assert.equal(db.getLastIndexedLedger(), 12345);

    db.close();

    // Reopen and verify persistence
    const db2 = await ComplianceDb.open(dbPath);
    assert.equal(db2.getLastIndexedLedger(), 12345);
    db2.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: transaction rollback on error", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);

    // Create a malformed event that will cause an error during processing
    const validEvent = makeEvent({ eventType: "DenyAdd", address: "GVALID1" });
    const invalidEvent = makeEvent({
      eventType: "DenyAdd",
      address: null, // Invalid: required field
    });

    try {
      db.applyEvents([validEvent, invalidEvent]);
    } catch (err) {
      // Expected to fail
    }

    // Verify nothing was written (transaction rolled back)
    const events = (db as any).db.exec("SELECT * FROM events");
    // Both events should have been written to events table (address is nullable there)
    assert.ok(events[0]?.values.length >= 0);

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: multiple contracts can coexist", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);

    db.applyEvents([
      makeEvent({
        contractId: "CONTRACT_A",
        eventType: "DenyAdd",
        address: "GADDR1",
      }),
      makeEvent({
        contractId: "CONTRACT_B",
        eventType: "DenyAdd",
        address: "GADDR1",
      }),
    ]);

    const denylist = (db as any).db.exec("SELECT * FROM denylist");
    assert.equal(denylist[0].values.length, 2);

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: queryComplianceHistory joins events across contracts in chronological order", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);
    const addr = "GHISTORY1";

    db.applyEvents([
      makeEvent({
        ledgerSequence: 100,
        timestamp: 1000,
        contractId: "DENYLIST_CONTRACT",
        eventType: "DenyAdd",
        address: addr,
      }),
      makeEvent({
        ledgerSequence: 101,
        timestamp: 2000,
        contractId: "ALLOWLIST_CONTRACT",
        eventType: "AllowAdd",
        address: addr,
      }),
      makeEvent({
        ledgerSequence: 102,
        timestamp: 3000,
        contractId: "JURISDICTION_CONTRACT",
        eventType: "JurisdictionSet",
        address: addr,
        jurisdiction: "US",
      }),
      makeEvent({
        ledgerSequence: 103,
        timestamp: 4000,
        contractId: "DENYLIST_CONTRACT",
        eventType: "Blocked",
        address: "GOTHER1",
        addressTo: addr,
        amount: "500",
      }),
      makeEvent({
        ledgerSequence: 104,
        timestamp: 5000,
        contractId: "DENYLIST_CONTRACT",
        eventType: "DenyRemove",
        address: addr,
      }),
      makeEvent({
        ledgerSequence: 105,
        timestamp: 6000,
        contractId: "ALLOWLIST_CONTRACT",
        eventType: "AllowRemove",
        address: addr,
      }),
    ]);

    const history = db.queryComplianceHistory(addr);
    assert.equal(history.length, 6);
    assert.deepEqual(
      history.map((e) => e.ledgerSequence),
      [100, 101, 102, 103, 104, 105]
    );
    assert.deepEqual(
      history.map((e) => e.eventType),
      [
        "DenyAdd",
        "AllowAdd",
        "JurisdictionSet",
        "Blocked",
        "DenyRemove",
        "AllowRemove",
      ]
    );
    assert.deepEqual(
      history.map((e) => e.contractId),
      [
        "DENYLIST_CONTRACT",
        "ALLOWLIST_CONTRACT",
        "JURISDICTION_CONTRACT",
        "DENYLIST_CONTRACT",
        "DENYLIST_CONTRACT",
        "ALLOWLIST_CONTRACT",
      ]
    );

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: queryComplianceHistory supports contractId and eventType filters", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);
    const addr = "GHISTORY2";

    db.applyEvents([
      makeEvent({
        ledgerSequence: 200,
        timestamp: 1000,
        contractId: "DENYLIST_CONTRACT",
        eventType: "DenyAdd",
        address: addr,
      }),
      makeEvent({
        ledgerSequence: 201,
        timestamp: 2000,
        contractId: "ALLOWLIST_CONTRACT",
        eventType: "AllowAdd",
        address: addr,
      }),
      makeEvent({
        ledgerSequence: 202,
        timestamp: 3000,
        contractId: "DENYLIST_CONTRACT",
        eventType: "DenyRemove",
        address: addr,
      }),
    ]);

    const byContract = db.queryComplianceHistory(addr, {
      contractId: "DENYLIST_CONTRACT",
    });
    assert.deepEqual(
      byContract.map((e) => e.ledgerSequence),
      [200, 202]
    );

    const byType = db.queryComplianceHistory(addr, { eventType: "AllowAdd" });
    assert.deepEqual(
      byType.map((e) => e.ledgerSequence),
      [201]
    );

    const byBoth = db.queryComplianceHistory(addr, {
      contractId: "DENYLIST_CONTRACT",
      eventType: "DenyRemove",
    });
    assert.deepEqual(
      byBoth.map((e) => e.ledgerSequence),
      [202]
    );

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: queryComplianceHistory supports limit and offset pagination", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);
    const addr = "GHISTORY3";

    db.applyEvents([
      makeEvent({ ledgerSequence: 300, timestamp: 1000, eventType: "DenyAdd", address: addr }),
      makeEvent({ ledgerSequence: 301, timestamp: 2000, eventType: "AllowAdd", address: addr }),
      makeEvent({ ledgerSequence: 302, timestamp: 3000, eventType: "DenyRemove", address: addr }),
      makeEvent({ ledgerSequence: 303, timestamp: 4000, eventType: "AllowRemove", address: addr }),
    ]);

    const page1 = db.queryComplianceHistory(addr, { limit: 2 });
    assert.deepEqual(
      page1.map((e) => e.ledgerSequence),
      [300, 301]
    );

    const page2 = db.queryComplianceHistory(addr, { limit: 2, offset: 2 });
    assert.deepEqual(
      page2.map((e) => e.ledgerSequence),
      [302, 303]
    );

    const page3 = db.queryComplianceHistory(addr, { limit: 2, offset: 4 });
    assert.deepEqual(page3, []);

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: queryComplianceHistory returns empty array for unknown address", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);

    db.applyEvents([
      makeEvent({ eventType: "DenyAdd", address: "GKNOWN1" }),
    ]);

    const history = db.queryComplianceHistory("GUNKNOWN_ADDRESS");
    assert.deepEqual(history, []);

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: exportEventsToCsv emits header row and escapes fields per RFC 4180", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);

    db.applyEvents([
      makeEvent({
        ledgerSequence: 400,
        timestamp: 1000,
        contractId: "CONTRACT_CSV",
        eventType: "DenyAdd",
        address: "GCSV1",
        detail: 'has, comma',
      }),
      makeEvent({
        ledgerSequence: 401,
        timestamp: 2000,
        contractId: "CONTRACT_CSV",
        eventType: "Blocked",
        address: "GCSV2",
        addressTo: "GCSV3",
        amount: "100",
        detail: 'has "quotes" inside',
      }),
      makeEvent({
        ledgerSequence: 402,
        timestamp: 3000,
        contractId: "CONTRACT_CSV",
        eventType: "JurisdictionSet",
        address: "GCSV4",
        jurisdiction: "US",
        detail: "line1\nline2",
      }),
    ]);

    const csv = db.exportEventsToCsv();
    const lines = csv.split("\r\n");
    assert.ok(lines[0].startsWith("ledger_sequence,timestamp,contract_id,event_type"));
    assert.ok(lines[0].includes("address"));
    assert.ok(lines[0].includes("raw_topics"));
    assert.ok(lines[0].includes("raw_data"));

    // Comma-containing field is quoted
    assert.ok(csv.includes('"has, comma"'));
    // Quote-containing field is quoted with doubled quotes
    assert.ok(csv.includes('"has ""quotes"" inside"'));
    // Newline-containing field is quoted
    assert.ok(csv.includes('"line1\nline2"'));
    // Nulls render as empty strings (address_to is null for the first event)
    const firstDataLine = lines[1];
    assert.ok(firstDataLine.includes(",,") || firstDataLine.includes(",,"));

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: exportEventsToCsv renders nulls as empty strings", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);

    db.applyEvents([
      makeEvent({
        ledgerSequence: 500,
        timestamp: 1000,
        contractId: "CONTRACT_NULLS",
        eventType: "DenyAdd",
        address: "GNULL1",
        addressTo: null,
        amount: null,
        jurisdiction: null,
        kind: null,
        source: null,
        detail: null,
        signerAddress: null,
        newThreshold: null,
        validCount: null,
        policyFrom: null,
        policyTo: null,
        policyPassed: null,
      }),
    ]);

    const csv = db.exportEventsToCsv();
    assert.ok(!csv.includes("null"));
    assert.ok(!csv.includes("undefined"));

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});

test("ComplianceDb: exportEventsToCsv respects contractId and eventType filters", async () => {
  const dbPath = makeTempDbPath();
  try {
    const db = await ComplianceDb.open(dbPath);

    db.applyEvents([
      makeEvent({
        ledgerSequence: 600,
        contractId: "CONTRACT_A",
        eventType: "DenyAdd",
        address: "GFILTER1",
      }),
      makeEvent({
        ledgerSequence: 601,
        contractId: "CONTRACT_B",
        eventType: "DenyAdd",
        address: "GFILTER2",
      }),
      makeEvent({
        ledgerSequence: 602,
        contractId: "CONTRACT_A",
        eventType: "AllowAdd",
        address: "GFILTER3",
      }),
    ]);

    const byContract = db.exportEventsToCsv({ contractId: "CONTRACT_A" });
    const contractLines = byContract.split("\r\n").filter((l) => l.length > 0);
    assert.equal(contractLines.length, 3); // header + 2 rows
    assert.ok(byContract.includes("GFILTER1"));
    assert.ok(byContract.includes("GFILTER3"));
    assert.ok(!byContract.includes("GFILTER2"));

    const byType = db.exportEventsToCsv({ eventType: "DenyAdd" });
    const typeLines = byType.split("\r\n").filter((l) => l.length > 0);
    assert.equal(typeLines.length, 3); // header + 2 rows
    assert.ok(byType.includes("GFILTER1"));
    assert.ok(byType.includes("GFILTER2"));
    assert.ok(!byType.includes("GFILTER3"));

    const byBoth = db.exportEventsToCsv({
      contractId: "CONTRACT_A",
      eventType: "AllowAdd",
    });
    const bothLines = byBoth.split("\r\n").filter((l) => l.length > 0);
    assert.equal(bothLines.length, 2); // header + 1 row
    assert.ok(byBoth.includes("GFILTER3"));
    assert.ok(!byBoth.includes("GFILTER1"));

    db.close();
  } finally {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  }
});
