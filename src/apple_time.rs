// Date conversion ported from imsg (https://github.com/steipete/imsg), MessageStore+Helpers.swift.
// Copyright (c) 2026 Peter Steinberger. MIT License.

/// Seconds between 1970-01-01 and 2001-01-01, the epoch `message.date` counts nanoseconds from.
const APPLE_EPOCH_OFFSET_SECONDS: i64 = 978_307_200;
const NANOS_PER_SECOND: i64 = 1_000_000_000;
const SECONDS_PER_DAY: i64 = 86_400;

pub fn apple_nanos_to_iso(apple_nanos: i64) -> String {
    let unix_seconds = apple_nanos.div_euclid(NANOS_PER_SECOND) + APPLE_EPOCH_OFFSET_SECONDS;
    let millis = apple_nanos.rem_euclid(NANOS_PER_SECOND) / 1_000_000;
    let (year, month, day) = civil_from_days(unix_seconds.div_euclid(SECONDS_PER_DAY));
    let second_of_day = unix_seconds.rem_euclid(SECONDS_PER_DAY);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z", second_of_day / 3600, second_of_day % 3600 / 60, second_of_day % 60)
}

/// Accepts `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM[:SS[.fff]]` with `Z` or a `+HH:MM` offset (UTC when omitted).
pub fn iso_to_apple_nanos(iso: &str) -> Result<i64, String> {
    let invalid = || format!("Invalid ISO 8601 date \"{iso}\"; use e.g. 2026-01-31 or 2026-01-31T18:30:00Z.");
    let trimmed = iso.trim();
    let (date_part, time_part) = match trimmed.split_once(['T', ' ']) {
        Some((date, time)) => (date, time),
        None => (trimmed, "00:00:00Z"),
    };
    let date_fields: Vec<i64> = date_part.split('-').map(|field| field.parse().map_err(|_| invalid())).collect::<Result<_, _>>()?;
    let [year, month, day] = date_fields[..] else { return Err(invalid()) };
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return Err(invalid());
    }

    let (clock, offset_seconds) = split_utc_offset(time_part).ok_or_else(invalid)?;
    let (whole_clock, fraction) = clock.split_once('.').unwrap_or((clock, "0"));
    let clock_fields: Vec<i64> = whole_clock.split(':').map(|field| field.parse().map_err(|_| invalid())).collect::<Result<_, _>>()?;
    let (hour, minute, second) = match clock_fields[..] {
        [hour, minute] => (hour, minute, 0),
        [hour, minute, second] => (hour, minute, second),
        _ => return Err(invalid()),
    };
    if hour > 23 || minute > 59 || second > 60 {
        return Err(invalid());
    }
    let fraction_nanos: i64 = format!("{fraction:0<9.9}").parse().map_err(|_| invalid())?;

    let unix_seconds = days_from_civil(year, month, day) * SECONDS_PER_DAY + hour * 3600 + minute * 60 + second - offset_seconds;
    Ok((unix_seconds - APPLE_EPOCH_OFFSET_SECONDS) * NANOS_PER_SECOND + fraction_nanos)
}

fn split_utc_offset(time: &str) -> Option<(&str, i64)> {
    if let Some(clock) = time.strip_suffix(['Z', 'z']) {
        return Some((clock, 0));
    }
    let Some(sign_index) = time.rfind(['+', '-']) else { return Some((time, 0)) };
    let (clock, offset) = time.split_at(sign_index);
    let sign = if offset.starts_with('-') { -1 } else { 1 };
    let digits: String = offset[1..].chars().filter(|character| *character != ':').collect();
    if digits.len() != 4 {
        return None;
    }
    let hours: i64 = digits[..2].parse().ok()?;
    let minutes: i64 = digits[2..].parse().ok()?;
    Some((clock, sign * (hours * 3600 + minutes * 60)))
}

// Howard Hinnant's civil calendar algorithms.
fn civil_from_days(days_since_unix_epoch: i64) -> (i64, i64, i64) {
    let shifted = days_since_unix_epoch + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 { month_index + 3 } else { month_index - 9 };
    (year_of_era + era * 400 + i64::from(month <= 2), month, day)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let shifted_year = if month <= 2 { year - 1 } else { year };
    let era = shifted_year.div_euclid(400);
    let year_of_era = shifted_year.rem_euclid(400);
    let day_of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apple_epoch_is_2001() {
        assert_eq!(apple_nanos_to_iso(0), "2001-01-01T00:00:00.000Z");
    }

    #[test]
    fn converts_a_known_timestamp() {
        // 2024-02-29T12:34:56.789Z is 1709210096 in Unix seconds.
        let apple_nanos = (1_709_210_096 - APPLE_EPOCH_OFFSET_SECONDS) * NANOS_PER_SECOND + 789_000_000;
        assert_eq!(apple_nanos_to_iso(apple_nanos), "2024-02-29T12:34:56.789Z");
        assert_eq!(iso_to_apple_nanos("2024-02-29T12:34:56.789Z").unwrap(), apple_nanos);
    }

    #[test]
    fn parses_offsets_and_date_only() {
        let midnight_utc = iso_to_apple_nanos("2024-03-01").unwrap();
        assert_eq!(iso_to_apple_nanos("2024-03-01T02:00:00+02:00").unwrap(), midnight_utc);
        assert_eq!(iso_to_apple_nanos("2024-02-29T19:00-05:00").unwrap(), midnight_utc);
    }

    #[test]
    fn rejects_garbage() {
        assert!(iso_to_apple_nanos("yesterday").is_err());
        assert!(iso_to_apple_nanos("2024-13-01").is_err());
    }
}
