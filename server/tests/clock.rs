//! `src/clock.rs` against chrono, which the Hub used for the same work before.
//!
//! The Hub is a binary crate, so the module is compiled into this test by path.
//! Stored dates, traffic periods and notification text were all produced under
//! chrono's rules; each function must give what chrono gives.
//!
//! The time zone belongs to the process. Changing `TZ` here would race every
//! other test that reads the environment, so the zone checks start this test
//! binary again, once per zone, with `TZ` set in the child's environment only.

#[allow(dead_code)]
#[path = "../src/clock.rs"]
mod clock;

use std::collections::BTreeSet;
use std::process::{Command, Stdio};

use chrono::{
    DateTime, Datelike, Local, MappedLocalTime, Months, NaiveDate, Offset, TimeZone, Timelike, Utc,
};

use clock::Date;

fn parts(date: NaiveDate) -> (i32, u32, u32) {
    (date.year(), date.month(), date.day())
}

fn own_parts(date: Date) -> (i32, u32, u32) {
    (date.year(), date.month(), date.day())
}

fn days_since_epoch(date: NaiveDate) -> i64 {
    (date - NaiveDate::from_ymd_opt(1970, 1, 1).unwrap()).num_days()
}

/// Every day of ten centuries: both conversions, validity, month lengths,
/// ordering, and the text form in both directions.
#[test]
fn civil_dates_match_chrono_day_by_day() {
    let mut reference = NaiveDate::from_ymd_opt(1500, 1, 1).unwrap();
    let mut previous: Option<Date> = None;
    let mut checked = 0;
    while reference.year() <= 2500 {
        let (year, month, day) = parts(reference);
        let days = days_since_epoch(reference);
        let date = Date::from_days(days).unwrap_or_else(|| panic!("{reference}"));
        assert_eq!(own_parts(date), (year, month, day));
        assert_eq!(date.days(), days, "{reference}");
        assert_eq!(Date::new(year, month, day), Some(date));
        assert_eq!(date.to_string(), reference.to_string());
        assert_eq!(date.to_string().parse::<Date>(), Ok(date));
        if day == 1 {
            let last = (28..=31).rev().find(|&d| NaiveDate::from_ymd_opt(year, month, d).is_some()).unwrap();
            assert_eq!(Date::days_in_month(year, month), last, "{reference}");
            assert_eq!(Date::new(year, month, last).map(own_parts), Some((year, month, last)));
            assert_eq!(Date::new(year, month, last + 1), None, "{reference}");
            assert_eq!(Date::new(year, month, 0), None);
        }
        if let Some(previous) = previous {
            assert!(previous < date && date > previous && previous != date, "{reference}");
        }
        previous = Some(date);
        reference = reference.succ_opt().unwrap();
        checked += 1;
    }
    assert_eq!(checked, 365_608, "1500-01-01 through 2500-12-31");
    assert_eq!(Date::new(2026, 0, 1), None);
    assert_eq!(Date::new(2026, 13, 1), None);
}

/// The whole range chrono supports, sampled, and exactly its two ends.
#[test]
fn the_supported_range_is_the_one_chrono_has() {
    let (first, last) = (days_since_epoch(NaiveDate::MIN), days_since_epoch(NaiveDate::MAX));
    assert_eq!((NaiveDate::MIN.year(), NaiveDate::MAX.year()), (Date::MIN_YEAR, Date::MAX_YEAR));
    let mut days = first;
    while days <= last {
        for days in [days, last - (days - first)] {
            let reference = NaiveDate::from_num_days_from_ce_opt((days + 719_163) as i32).unwrap();
            let date = Date::from_days(days).unwrap_or_else(|| panic!("{reference}"));
            assert_eq!(own_parts(date), parts(reference));
            assert_eq!(date.days(), days);
            assert_eq!(date.to_string(), reference.to_string());
            assert_eq!(date.to_string().parse::<Date>(), Ok(date), "{reference}");
            assert_eq!(reference.to_string().parse::<NaiveDate>(), Ok(reference));
        }
        days += 9_973;
    }
    for outside in [first - 1, last + 1, i64::MIN, i64::MAX] {
        assert_eq!(Date::from_days(outside), None);
    }
    assert_eq!(Date::new(Date::MIN_YEAR - 1, 12, 31), None);
    assert_eq!(Date::new(Date::MAX_YEAR + 1, 1, 1), None);
    // An instant has a local reading only where chrono could hold one.
    assert_eq!(first * 86_400, DateTime::<Utc>::MIN_UTC.timestamp());
    assert_eq!(last * 86_400 + 86_399, DateTime::<Utc>::MAX_UTC.timestamp());
    for outside in [first * 86_400 - 1, last * 86_400 + 86_400, i64::MIN, i64::MAX] {
        assert_eq!(clock::local(outside), None);
        assert!(Local.timestamp_opt(outside, 0).single().is_none());
    }
}

/// Month arithmetic from every day of six years, two of them leap, and from
/// the days a century rule or the end of the range decides.
#[test]
fn adding_months_matches_chrono() {
    let mut starts = Vec::new();
    let mut day = NaiveDate::from_ymd_opt(2023, 1, 1).unwrap();
    while day.year() <= 2028 {
        starts.push(day);
        day = day.succ_opt().unwrap();
    }
    assert_eq!(starts.len(), 2_192);
    for (year, month) in
        [(1899, 12), (1900, 1), (2000, 1), (2099, 11), (Date::MIN_YEAR, 1), (Date::MAX_YEAR, 12)]
    {
        starts.extend((28..=31).filter_map(|d| NaiveDate::from_ymd_opt(year, month, d)));
    }
    let mut steps: Vec<u32> = (0..=60).collect();
    steps.extend([
        100,
        1_199,
        1_200,
        2_827_500,
        3_145_704,
        3_145_705,
        6_291_419,
        6_291_420,
        i32::MAX as u32,
        i32::MAX as u32 + 1,
        u32::MAX,
    ]);
    let (mut clamped, mut refused) = (0, 0);
    for &start in &starts {
        let (year, month, day) = parts(start);
        let date = Date::new(year, month, day).unwrap();
        for &months in &steps {
            let reference = start.checked_add_months(Months::new(months)).map(parts);
            assert_eq!(date.add_months(months).map(own_parts), reference, "{start} + {months}");
            clamped += usize::from(reference.is_some_and(|(_, _, d)| d != day));
            refused += usize::from(reference.is_none());
        }
    }
    assert!(clamped > 1_000 && refused > 1_000, "{clamped} clamped, {refused} refused");
}

/// The text chrono's `FromStr` took for a date and the text it refused.
#[test]
fn dates_parse_as_chrono_parses_them() {
    let years = [
        "2026",
        "026",
        "26",
        "6",
        "",
        "02026",
        "20261",
        "+2026",
        "-2026",
        "+02026",
        "+6",
        "-0",
        "+0",
        "0000",
        "0001",
        "9999",
        "10000",
        "+10000",
        "+262142",
        "+262143",
        "-262143",
        "-262144",
        "+2147483648",
        "-2147483649",
        "+99999999999999999999",
        "--1",
        "+-1",
        "+ 2026",
        " 2026",
        "2026 ",
        "\t2026",
        "\u{3000}2026",
        "２０２６",
        "2o26",
    ];
    let months = ["12", "1", "01", "001", "0", "00", "13", "2", "", " 2", "2 ", "+2", "-2", "2x", "１"];
    let days = ["31", "1", "01", "001", "0", "00", "32", "29", "30", "", " 4", "4 ", "4\n", "+4", "4x", "４"];
    let (mut accepted, mut refused) = (0, 0);
    let mut check = |text: &str| {
        let reference = text.parse::<NaiveDate>().ok().map(parts);
        assert_eq!(text.parse::<Date>().ok().map(own_parts), reference, "{text:?}");
        if let Some((year, month, day)) = reference {
            accepted += 1;
            let date = Date::new(year, month, day).unwrap();
            assert_eq!(date.to_string(), NaiveDate::from_ymd_opt(year, month, day).unwrap().to_string());
        } else {
            refused += 1;
        }
    };
    for year in years {
        for month in months {
            for day in days {
                for (before, after) in
                    [("-", "-"), (" - ", " - "), ("-", "/"), ("", "-"), ("\u{a0}-", "-\u{2003}")]
                {
                    check(&format!("{year}{before}{month}{after}{day}"));
                }
            }
        }
    }
    for text in [
        "",
        " ",
        "-",
        "--",
        "foo",
        "2026",
        "2026-12",
        "2026-12-",
        "2026-12-04-",
        "2026--12-04",
        "2026-12-04T00:00:00",
        "2026-12-04 00:00",
        "2026-12-04Z",
        "2026-12-04\0",
        "2023-02-29",
        "2024-02-29",
        "1900-02-29",
        "2000-02-29",
        "2026-04-31",
        "2026-06-31",
        "2026-09-31",
        "2026-11-31",
        "20261204",
        "2026/12/04",
        "12-04-2026",
        "  2026  -  12  -  04  ",
        "\n2026\n-\n12\n-\n04\n",
    ] {
        check(text);
    }
    assert!(accepted > 1_500 && refused > 1_500, "{accepted} accepted, {refused} refused");
}

/// Zones for [`local_time_matches_chrono_in_other_zones`], each with what the
/// child must find in it. The first four are POSIX rules, which need no zone
/// database; the rest are skipped on a host that does not have them.
const ZONES: [(&str, &str); 20] = [
    ("UTC0", "fixed"),
    ("<+0545>-5:45", "fixed"),
    ("EST5EDT,M3.2.0,M11.1.0", "dst"),
    ("<-03>3<-02>,M11.1.0/0,M2.3.0/0", "midnight"),
    ("Asia/Shanghai", "dst"),
    ("Asia/Kolkata", "dst"),
    ("Asia/Kathmandu", "dst"),
    ("Europe/Berlin", "dst"),
    ("Europe/Dublin", "dst"),
    ("America/New_York", "dst"),
    ("America/Sao_Paulo", "midnight"),
    ("America/Santiago", "midnight"),
    ("America/Havana", "midnight"),
    ("Asia/Beirut", "midnight"),
    ("Africa/Cairo", "midnight"),
    ("Africa/Casablanca", "dst"),
    ("Australia/Sydney", "dst"),
    ("Australia/Lord_Howe", "dst"),
    ("Pacific/Apia", "day"),
    ("Antarctica/Troll", "dst"),
];
const RULES: usize = 4;
const DATABASE: &str = "/usr/share/zoneinfo";

const EXPECT: &str = "ROMI_CLOCK_TEST_EXPECT";

/// The zone this process runs in: the host's when the suite starts it, one of
/// [`ZONES`] when [`local_time_matches_chrono_in_other_zones`] does.
///
/// chrono is followed with two exceptions, both counted in the line the test
/// prints:
///
/// * Under a bare POSIX rule chrono placed the changes of the years before 1970
///   differently from the C library, which applies the rule to every year, so
///   such a zone is compared from 1970.
/// * Where a rule's daylight-saving period spans the new year, chrono gave no
///   answer for the time a skipped stretch begins at; everywhere else it gave
///   the instant of the change, which is what `clock::instant` always gives.
///   The start of a day, which is all the Hub asks for, comes out the same.
#[test]
fn local_time_matches_chrono_in_this_zone() {
    let expect = std::env::var(EXPECT).ok();
    let zone = std::env::var("TZ").ok();
    let rule = zone
        .as_deref()
        .is_some_and(|tz| !std::path::Path::new(DATABASE).join(tz.trim_start_matches(':')).is_file());
    let first_year = if rule { 1970 } else { 1900 };
    let zone = zone.unwrap_or_else(|| "the host's zone".into());

    // The present moment, read between two chrono readings of the same second.
    loop {
        let before = Local::now();
        let (seconds, millis, now, today) =
            (clock::now(), clock::now_millis(), clock::local_now(), Date::today());
        let after = Local::now();
        if before.timestamp() != after.timestamp() {
            continue;
        }
        assert_eq!(seconds, before.timestamp());
        assert!((before.timestamp_millis()..=after.timestamp_millis()).contains(&millis));
        assert_eq!(now.compact(), before.format("%Y%m%d-%H%M%S").to_string());
        assert_eq!(today.to_string(), before.date_naive().to_string());
        break;
    }

    // An instant read as local time, and the two strings the Hub writes of it.
    let instant = |ts: i64| {
        let reference = Local.timestamp_opt(ts, 0).single().unwrap();
        let own = clock::local(ts).unwrap_or_else(|| panic!("{zone}: no local time at {ts}"));
        assert_eq!(own.date.to_string(), reference.date_naive().to_string(), "{zone} at {ts}");
        assert_eq!(
            (own.hour, own.minute, own.second),
            (reference.hour(), reference.minute(), reference.second()),
            "{zone} at {ts}"
        );
        assert_eq!(own.offset, reference.offset().fix().local_minus_utc(), "{zone} at {ts}");
        assert_eq!(own.short(), reference.format("%m-%d %H:%M %:z").to_string(), "{zone} at {ts}");
        assert_eq!(own.compact(), reference.format("%Y%m%d-%H%M%S").to_string(), "{zone} at {ts}");
        own
    };

    // A local time on the hour turned into an instant, as chrono's `earliest`
    // did it. Returns the instant and whether a clock really reads that time
    // then; it does not when the time is where a skipped stretch begins.
    let (mut skipped, mut repeated, mut unanswered) = (0, 0, 0);
    let mut hour = |date: Date, reference: NaiveDate, hour: u32| {
        let context = format!("{zone}: {reference} {hour}h");
        let own = clock::instant(date, hour);
        let shown = own.is_some_and(|at| {
            let read = clock::local(at).unwrap();
            (read.date, read.hour, read.minute, read.second) == (date, hour, 0, 0)
        });
        let begins_skip = own.is_some_and(|at| {
            let (before, after) = (clock::local(at - 1).unwrap().offset, clock::local(at).unwrap().offset);
            at + i64::from(before) == date.days() * 86_400 + i64::from(hour) * 3_600 && after > before
        });
        assert!(own.is_none() || shown != begins_skip, "{context}");
        skipped += usize::from(!shown);
        match Local.from_local_datetime(&reference.and_hms_opt(hour, 0, 0).unwrap()) {
            MappedLocalTime::Single(at) => assert_eq!(own, Some(at.timestamp()), "{context}"),
            // Named for the order chrono documents, which is not the order it
            // returns for the local zone: the first is the later instant.
            MappedLocalTime::Ambiguous(first, second) => {
                assert!(first >= second, "{context}");
                assert_eq!(own, Some(first.timestamp()), "{context}");
                repeated += usize::from(first > second);
            }
            MappedLocalTime::None => {
                assert!(!shown, "{context}");
                unanswered += usize::from(begins_skip);
            }
        }
        (own, shown)
    };

    let mut offsets = BTreeSet::new();
    let (mut moved_midnights, mut moved_days, mut days) = (0, 0, 0);
    let mut reference = NaiveDate::from_ymd_opt(first_year, 1, 1).unwrap();
    while reference.year() <= 2100 {
        let (year, month, day) = parts(reference);
        let date = Date::new(year, month, day).unwrap();
        let start = date.days() * 86_400;
        let around = [start - 86_400, start, start + 45_296, start + 2 * 86_400].map(|ts| instant(ts).offset);
        offsets.extend(around);
        let (midnight, shown) = hour(date, reference, 0);
        // Every hour and every quarter of an hour on a day near a change of
        // offset, and on one day in twenty-nine besides.
        if !shown || around.iter().any(|&offset| offset != around[0]) || days % 29 == 0 {
            for quarter in -96..192 {
                instant(start + quarter * 900);
            }
            let hours: Vec<Option<i64>> =
                std::iter::once(midnight).chain((1..24).map(|h| hour(date, reference, h).0)).collect();
            // The start of the day as the Hub's traffic periods take it.
            let own = hours.iter().copied().flatten().next().unwrap_or(start);
            let chrono = (0..24)
                .find_map(|h| Local.from_local_datetime(&reference.and_hms_opt(h, 0, 0)?).earliest())
                .map_or_else(
                    || reference.and_hms_opt(0, 0, 0).unwrap_or_default().and_utc().timestamp(),
                    |t| t.timestamp(),
                );
            assert_eq!(own, chrono, "{zone}: start of {reference}");
            moved_midnights += usize::from(!shown);
            moved_days += usize::from(instant(own).date != date);
        }
        reference = reference.succ_opt().unwrap();
        days += 1;
    }
    assert!(days >= 47_847, "at least 1970-01-01 through 2100-12-31");
    println!(
        "{zone}: from {first_year}, {} offsets, {skipped} skipped and {repeated} repeated hours, \
         {moved_midnights} skipped midnights, {moved_days} days that start on another date, \
         {unanswered} skipped hours chrono gave no instant for",
        offsets.len()
    );
    match expect.as_deref() {
        None => {}
        Some("fixed") => assert_eq!((offsets.len(), skipped, repeated), (1, 0, 0), "{zone}"),
        Some("dst") => assert!(offsets.len() > 1 && skipped > 0 && repeated > 0, "{zone}"),
        Some("midnight") => assert!(moved_midnights > 10 && repeated > 0, "{zone}"),
        Some("day") => assert!(moved_days > 0 && offsets.len() > 1, "{zone}"),
        Some(other) => panic!("unknown expectation {other}"),
    }
}

#[test]
fn local_time_matches_chrono_in_other_zones() {
    let test = std::env::current_exe().unwrap();
    let mut children = Vec::new();
    for (index, (zone, expect)) in ZONES.into_iter().enumerate() {
        if index >= RULES && !std::path::Path::new(DATABASE).join(zone).is_file() {
            println!("{zone} is not in this host's zone database; not checked");
            continue;
        }
        let child = Command::new(&test)
            .args(["--exact", "local_time_matches_chrono_in_this_zone", "--nocapture"])
            .env("TZ", zone)
            .env(EXPECT, expect)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        children.push((zone, child));
    }
    assert!(children.len() >= RULES);
    for (zone, child) in children {
        let output = child.wait_with_output().unwrap();
        let (out, err) = (String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
        assert!(output.status.success(), "TZ={zone}\n{out}\n{err}");
        assert!(out.contains("1 passed"), "TZ={zone} ran no test\n{out}");
        if let Some(summary) = out.lines().find(|line| line.starts_with(zone)) {
            println!("{summary}");
        }
    }
}
