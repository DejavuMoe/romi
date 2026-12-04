//! The wall clock, civil dates and the Hub's local time zone.
//!
//! `std` supplies the clock and the calendar arithmetic is here. The time zone
//! is the C library's: it reads `TZ` and `/etc/localtime` as every other
//! program on the host does, and this module asks it one question only -- the
//! offset from UTC at an instant. A local time is turned back into an instant
//! from those offsets rather than through `mktime`, whose answer for a time a
//! daylight-saving change skips or repeats differs between C libraries.
//!
//! `server/tests/clock.rs` checks every function here against `chrono`.

use std::fmt;
use std::str::FromStr;
use std::time::{SystemTime, UNIX_EPOCH};

const DAY: i64 = 86_400;

/// Unix seconds. A clock set before 1970 reads as zero.
pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

/// Unix milliseconds. A clock set before 1970 reads as zero.
pub fn now_millis() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

/// A day in the proleptic Gregorian calendar, ordered chronologically.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Date {
    year: i32,
    month: u8,
    day: u8,
}

/// The reason a string is not a [`Date`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidDate;

impl Date {
    /// The years a date may fall in. Stored dates were written under these
    /// bounds, so a wider range would start accepting what was refused.
    pub const MIN_YEAR: i32 = -262_143;
    pub const MAX_YEAR: i32 = 262_142;

    /// `None` for a day the calendar does not have.
    pub fn new(year: i32, month: u32, day: u32) -> Option<Date> {
        let valid = (Self::MIN_YEAR..=Self::MAX_YEAR).contains(&year)
            && (1..=12).contains(&month)
            && (1..=Self::days_in_month(year, month)).contains(&day);
        valid.then_some(Date { year, month: month as u8, day: day as u8 })
    }

    pub fn year(self) -> i32 {
        self.year
    }

    pub fn month(self) -> u32 {
        u32::from(self.month)
    }

    pub fn day(self) -> u32 {
        u32::from(self.day)
    }

    pub fn days_in_month(year: i32, month: u32) -> u32 {
        match month {
            4 | 6 | 9 | 11 => 30,
            2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
            2 => 28,
            _ => 31,
        }
    }

    /// Days since 1970-01-01, negative before it.
    pub fn days(self) -> i64 {
        // Years run from March, so the leap day is the last of its year, in
        // eras of 400 years, each exactly 146,097 days long.
        let month = i64::from(self.month);
        let year = i64::from(self.year) - i64::from(month <= 2);
        let (era, year_of_era) = (year.div_euclid(400), year.rem_euclid(400));
        let day_of_year =
            (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + i64::from(self.day) - 1;
        let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
        era * 146_097 + day_of_era - 719_468
    }

    /// The inverse of [`Date::days`]; `None` outside the supported years.
    pub fn from_days(days: i64) -> Option<Date> {
        let shifted = days.checked_add(719_468)?;
        let (era, day_of_era) = (shifted.div_euclid(146_097), shifted.rem_euclid(146_097));
        let year_of_era =
            (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
        let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
        let shifted_month = (5 * day_of_year + 2) / 153;
        let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
        let month = if shifted_month < 10 { shifted_month + 3 } else { shifted_month - 9 };
        let year = era.checked_mul(400)?.checked_add(year_of_era + i64::from(month <= 2))?;
        Date::new(i32::try_from(year).ok()?, month as u32, day as u32)
    }

    /// The same day of the month `months` later, or that month's last day when
    /// it is shorter. `None` past the supported years.
    pub fn add_months(self, months: u32) -> Option<Date> {
        let total = (self.year * 12 + i32::from(self.month) - 1).checked_add(i32::try_from(months).ok()?)?;
        let (year, month) = (total.div_euclid(12), total.rem_euclid(12) as u32 + 1);
        Date::new(year, month, self.day().min(Self::days_in_month(year, month)))
    }

    /// Today in the Hub's time zone.
    pub fn today() -> Date {
        local_now().date
    }
}

/// A year as ISO 8601 writes it: four digits, or signed outside 0000-9999.
struct Year(i32);

impl fmt::Display for Year {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if (0..=9999).contains(&self.0) {
            write!(f, "{:04}", self.0)
        } else {
            write!(f, "{:+05}", self.0)
        }
    }
}

/// `2026-12-04`.
impl fmt::Display for Date {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}-{:02}-{:02}", Year(self.year), self.month, self.day)
    }
}

/// Year, month and day separated by `-`, read as leniently as the dates
/// already stored were: white space may surround each part, the month and day
/// may be one digit, and a year is up to four digits or any number after a sign.
impl FromStr for Date {
    type Err = InvalidDate;

    fn from_str(s: &str) -> Result<Date, InvalidDate> {
        let parse = || {
            let (year, rest) = number(s, 4, true)?;
            let (month, rest) = number(rest.trim_start().strip_prefix('-')?, 2, false)?;
            let (day, rest) = number(rest.trim_start().strip_prefix('-')?, 2, false)?;
            if !rest.trim_start().is_empty() {
                return None;
            }
            Date::new(i32::try_from(year).ok()?, u32::try_from(month).ok()?, u32::try_from(day).ok()?)
        };
        parse().ok_or(InvalidDate)
    }
}

/// A run of at most `width` leading digits, after any white space, and what
/// follows it. A `signed` number may open with `+` or `-`, and then has no
/// width limit.
fn number(s: &str, width: usize, signed: bool) -> Option<(i64, &str)> {
    let s = s.trim_start();
    let (negative, digits, width) = match s.as_bytes().first() {
        Some(b'-') if signed => (true, &s[1..], usize::MAX),
        Some(b'+') if signed => (false, &s[1..], usize::MAX),
        _ => (false, s, width),
    };
    let len = digits.bytes().take(width).take_while(u8::is_ascii_digit).count();
    if len == 0 {
        return None;
    }
    let value =
        digits[..len].bytes().try_fold(0i64, |n, c| n.checked_mul(10)?.checked_add(i64::from(c - b'0')))?;
    Some((if negative { -value } else { value }, &digits[len..]))
}

/// An instant as a clock in the Hub's time zone shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LocalTime {
    pub date: Date,
    pub hour: u32,
    pub minute: u32,
    pub second: u32,
    /// Seconds east of UTC.
    pub offset: i32,
}

impl LocalTime {
    /// Unix second `ts` as a clock `offset` seconds east of UTC shows it.
    fn at(ts: i64, offset: i32) -> Option<LocalTime> {
        let wall = ts.checked_add(i64::from(offset))?;
        let second_of_day = wall.rem_euclid(DAY) as u32;
        Some(LocalTime {
            date: Date::from_days(wall.div_euclid(DAY))?,
            hour: second_of_day / 3_600,
            minute: second_of_day / 60 % 60,
            second: second_of_day % 60,
            offset,
        })
    }

    /// `20261204-153007`, for a file name.
    pub fn compact(&self) -> String {
        let (date, year) = (self.date, Year(self.date.year));
        format!("{year}{:02}{:02}-{:02}{:02}{:02}", date.month, date.day, self.hour, self.minute, self.second)
    }

    /// `12-04 15:30 +08:00`: the offset is to the nearest minute.
    pub fn short(&self) -> String {
        let sign = if self.offset < 0 { '-' } else { '+' };
        let minutes = (self.offset.unsigned_abs() + 30) / 60;
        format!(
            "{:02}-{:02} {:02}:{:02} {sign}{:02}:{:02}",
            self.date.month,
            self.date.day,
            self.hour,
            self.minute,
            minutes / 60,
            minutes % 60
        )
    }
}

/// The local reading of unix second `ts`. `None` outside the supported years.
pub fn local(ts: i64) -> Option<LocalTime> {
    let first = Date::new(Date::MIN_YEAR, 1, 1)?.days() * DAY;
    let last = Date::new(Date::MAX_YEAR, 12, 31)?.days() * DAY + DAY - 1;
    if !(first..=last).contains(&ts) {
        return None;
    }
    reload_zone();
    LocalTime::at(ts, offset_at(ts)?)
}

/// The present moment in the Hub's time zone.
pub fn local_now() -> LocalTime {
    // UTC for a clock the C library cannot place, and the epoch for one past
    // the supported years.
    let ts = now();
    local(ts).or_else(|| LocalTime::at(ts, 0)).unwrap_or(LocalTime {
        date: Date { year: 1970, month: 1, day: 1 },
        hour: 0,
        minute: 0,
        second: 0,
        offset: 0,
    })
}

/// The unix second at which a clock in the Hub's time zone reads `hour`:00:00
/// on `date`.
///
/// A clock set back shows a time twice, and the answer is the second showing.
/// A clock set forward skips a stretch: the time the stretch begins at is the
/// instant of the change, and a time inside it is `None`.
///
/// These are the answers the stored traffic periods were cut with. The Hub took
/// them from chrono's `earliest()`, which for the local zone returned the later
/// instant of a repeated time and placed the start of a skipped stretch at the
/// change.
pub fn instant(date: Date, hour: u32) -> Option<i64> {
    let wall = date.days() * DAY + i64::from(hour) * 3_600;
    reload_zone();
    // An instant reads `wall` exactly when it lies at `wall - offset` under the
    // offset in force there. No offset is a day or more, so the answers lie
    // within a day of `wall` taken as UTC; every offset in force in that
    // stretch is a candidate, and a period of one that lasts an hour or longer
    // is met by an hourly walk.
    let mut found: Option<i64> = None;
    for step in -25..=25 {
        let Some(offset) = offset_at(wall + step * 3_600) else { continue };
        let at = wall - i64::from(offset);
        let after = offset_at(at);
        let reads = after == Some(offset);
        // The second before `at` still read under `offset`, and at `at` the
        // clock went forward: `wall` is where the skipped stretch begins.
        let skipped_from = after > Some(offset) && offset_at(at - 1) == Some(offset);
        if reads || skipped_from {
            found = Some(found.map_or(at, |other| other.max(at)));
        }
    }
    found
}

/// Has the C library notice a changed `TZ` or `/etc/localtime`. `localtime_r`
/// alone is allowed to keep the zone it first loaded, and glibc does.
fn reload_zone() {
    extern "C" {
        /// POSIX `tzset`, which the `libc` crate does not declare for Linux.
        fn tzset();
    }
    // SAFETY: the declaration is the C prototype, `void tzset(void)`, and both
    // glibc and musl define it. It guards its own state with the C library's
    // lock. It reads the environment, which is sound while no other thread is
    // writing it, and the Hub never writes its environment.
    unsafe { tzset() }
}

/// Seconds east of UTC in force at unix second `ts`, in the zone last loaded.
fn offset_at(ts: i64) -> Option<i32> {
    // `time_t` is 64 bits wide on every target the Hub is built for.
    let time: libc::time_t = ts;
    // SAFETY: `tm` holds integers and one pointer, for which all-zero bytes are
    // a value. `localtime_r` reads `time` and writes only `tm`, both live for
    // the call, and keeps no static result as `localtime` does, so concurrent
    // calls do not share a buffer. A null return means `tm` was not filled in
    // and nothing is read from it.
    let offset = unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&time, &mut tm).is_null() {
            return None;
        }
        tm.tm_gmtoff
    };
    i32::try_from(offset).ok()
}
