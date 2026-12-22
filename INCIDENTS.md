# Lead Desk Incident Report

## Overview

This report documents six issues identified and fixed in the Lead Desk application. Each fix includes regression test coverage.

**Application:** Lead Desk  
**Stack:** React, Express, SQLite  
**Date:** 22 December 2026

## Incident 1: Incorrect digest date calculation

**Problem**

The daily digest could calculate the wrong date because the implementation relied on local timezone parsing. The application runs in AWS Lambda, where the server timezone may differ from Indian Standard Time (IST).

**Root cause**

The previous implementation created date values without explicitly specifying the IST timezone offset.

**Fix**

Updated `server/lib/digest.js` to calculate the previous IST calendar day using UTC-based date operations and the explicit `+05:30` offset.

**Regression test**

`digest window covers the complete previous IST calendar day`

The test verifies the expected date and the start and end timestamps of the previous IST calendar day.

## Incident 2: Unreliable dashboard lead counter

**Problem**

The dashboard used an in-memory counter to track leads created during the current day. This could produce incorrect counts when multiple Lambda instances handled requests or when an instance restarted.

**Root cause**

The counter existed only in application memory and was not shared between server instances.

**Fix**

Removed the in-memory counter and changed the statistics endpoint to calculate the count directly from SQLite using the current IST day's start and end timestamps.

**Regression test**

`dashboard lead count comes from database for the current IST day`

The test verifies that records within the current IST day are counted and records outside that day are excluded.

## Incident 3: Inefficient lead listing queries

**Problem**

The lead listing endpoint used additional database queries for each lead to retrieve its owner and notes count. This created an N+1 query pattern.

**Root cause**

Owner and note information was retrieved separately inside a loop rather than through a combined database query.

**Fix**

Updated the lead listing endpoint in `server/app.js` to use `LEFT JOIN`, `COUNT`, and `GROUP BY` to retrieve lead information, owner names, and notes counts together.

**Regression test**

`lead listing returns correct owner name and notes count`

The test verifies that the API returns the expected owner name and notes count.

## Incident 4: Incorrect team-based access control

**Problem**

Managers could potentially access leads belonging to another team. Lead detail and note operations also needed to enforce the same access restrictions.

**Root cause**

The lead access scope did not consistently restrict manager access to their own team.

**Fix**

Updated `server/lib/access.js` to apply role-based access rules:

- Admins can access all leads.
- Managers can access leads belonging to their own team.
- Members can access leads in their team that are assigned to them or are unassigned.

Applied the access scope to lead listing, lead detail, and note creation endpoints.

**Regression tests**

- `manager can only see leads from their own team`
- `manager cannot access or add notes to another team lead`

## Incident 5: Notes migration did not copy existing data

**Problem**

Existing notes could have an empty `content` field after the database migration, even when the old `body` field contained note text.

**Root cause**

Migration `003_notes_content.sql` used an incorrect condition:

`WHERE content IS NOT NULL`

This selected rows that already had content instead of rows where content was missing.

**Fix**

Added a new migration, `004_fix_notes_content.sql`, to copy existing note text into the new column where `content IS NULL`.

The previously applied migration was left unchanged to avoid modifying production migration history.

**Regression test**

`migration copies old note body into missing content`

The test creates a legacy database state and verifies that the new migration copies the old note text correctly.

## Incident 6: Duplicate enquiry submissions

**Problem**

Users on slow mobile connections could tap the enquiry submission button multiple times, creating duplicate leads and sending multiple thank-you emails.

**Root cause**

The backend did not enforce uniqueness for enquiry submission identifiers.

**Fix**

Added migration `005_unique_submission_id.sql`, which creates a partial unique index on non-empty submission IDs while preserving existing leads.

Updated the enquiry endpoint in `server/app.js` to:

- Accept and normalize a submission identifier.
- Use SQLite conflict handling to prevent duplicate lead creation.
- Return the existing lead ID when a duplicate request is received.
- Send the thank-you email only for a newly created lead.

**Regression test**

`duplicate enquiry submission creates only one lead and one email`

The test submits the same enquiry twice and verifies that only one lead and one outbox email are created.

## Test results

Executed:

`npm test`

**Result: 11 tests passed, 0 failed.**

Executed:

`git diff --check`

**Result: No whitespace errors reported.**

## Summary

All six identified bug areas have been addressed. Regression tests cover the corrected behavior, and two new database migrations were added without modifying the previously applied migrations.