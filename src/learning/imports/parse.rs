use super::super::{ApiResult, invalid};
use calamine::{Reader, Xlsx};
use serde::Serialize;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Seek};

#[derive(Serialize)]
pub(super) struct Row {
    pub row: i64,
    pub material: Value,
}

fn fields(headers: &[String], values: impl Iterator<Item = Value>) -> Value {
    Value::Object(headers.iter().cloned().zip(values).collect())
}

/// Pasted text holds one item per chunk, separated by lines of three or more dashes.
/// Blank chunks are dropped, and text with no separator stays one chunk.
fn split_paste(text: &str) -> Vec<&str> {
    let mut chunks = Vec::new();
    let mut start = 0;
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        let bare = line.trim();
        if bare.len() >= 3 && bare.bytes().all(|c| c == b'-') {
            chunks.push(&text[start..offset]);
            start = offset + line.len();
        }
        offset += line.len();
    }
    chunks.push(&text[start..]);
    if chunks.len() == 1 {
        return chunks
            .into_iter()
            .filter(|c| !c.trim().is_empty())
            .collect();
    }
    chunks
        .into_iter()
        .map(|c| c.trim_matches(['\r', '\n']))
        .filter(|c| !c.trim().is_empty())
        .collect()
}

/// How an expected answer is graded. An explicit `grading` of `exact` or `criteria` wins.
/// Otherwise an answer that is not a string, or is a string of at most 80 characters on one
/// line, is compared exactly, and a longer or multi-line answer is judged against criteria.
pub(super) fn grading(explicit: Option<&Value>, expected: &Value) -> Result<&'static str, String> {
    match explicit {
        None | Some(Value::Null) => {}
        Some(Value::String(s)) if s.trim().is_empty() => {}
        Some(Value::String(s)) if s == "exact" => return Ok("exact"),
        Some(Value::String(s)) if s == "criteria" => return Ok("criteria"),
        Some(_) => return Err(r#"grading must be "exact" or "criteria""#.into()),
    }
    Ok(match expected.as_str() {
        Some(s) if s.chars().count() > 80 || s.contains(['\n', '\r']) => "criteria",
        _ => "exact",
    })
}

/// Validate each row's grading choice and mark answer rows that need criteria, so the
/// conversion drafts criteria from the expected answer instead of comparing it exactly.
pub(super) fn choose_grading(rows: &mut [Row]) -> ApiResult<()> {
    for r in rows {
        let Value::Object(fields) = &mut r.material else {
            continue;
        };
        let expected = fields.get("expected").cloned().unwrap_or(Value::Null);
        let choice = grading(fields.get("grading"), &expected)
            .map_err(|e| invalid(format!("Row {}: {e}", r.row)))?;
        if fields.contains_key("input") && fields.contains_key("expected") && choice == "criteria" {
            fields.insert("grading".into(), json!("criteria"));
        }
    }
    Ok(())
}

pub(super) fn parse_rows(format: &str, mut file: impl Read + Seek) -> ApiResult<Vec<Row>> {
    const MAX_ROWS: usize = 10_000;
    let limit_error = || invalid("Import exceeds 10,000 rows");
    let mut rows = Vec::new();
    match format {
        "csv" => {
            let mut csv = csv::Reader::from_reader(file);
            let headers = csv
                .headers()
                .map_err(|_| invalid("Invalid CSV header"))?
                .iter()
                .map(String::from)
                .collect::<Vec<_>>();
            for record in csv.records() {
                if rows.len() >= MAX_ROWS {
                    return Err(limit_error());
                }
                let r = record.map_err(|e| {
                    invalid(format!(
                        "Invalid CSV on line {}",
                        e.position().map_or(1, |p| p.line())
                    ))
                })?;
                rows.push(Row {
                    row: r.position().unwrap().line() as i64,
                    material: fields(&headers, r.iter().map(|v| json!(v))),
                });
            }
        }
        "xlsx" => {
            // Bound expanded XML and use sparse cells so a distant cell cannot allocate a dense sheet.
            let mut archive = zip::ZipArchive::new(&mut file)
                .map_err(|_| invalid("Invalid spreadsheet archive"))?;
            let mut remaining = 256 * 1024 * 1024u64;
            for i in 0..archive.len() {
                let entry = archive
                    .by_index(i)
                    .map_err(|_| invalid("Invalid spreadsheet entry"))?;
                let count = std::io::copy(&mut entry.take(remaining + 1), &mut std::io::sink())
                    .map_err(|_| invalid("Invalid spreadsheet entry"))?;
                remaining = remaining
                    .checked_sub(count)
                    .ok_or_else(|| invalid("Spreadsheet exceeds expanded size limit"))?;
            }
            drop(archive);
            file.rewind()
                .map_err(|_| invalid("Unreadable spreadsheet"))?;
            let mut book: Xlsx<_> = Xlsx::new(file).map_err(|_| invalid("Invalid spreadsheet"))?;
            let names = book.sheet_names();
            for (index, name) in names.iter().enumerate() {
                let mut reader = book
                    .worksheet_cells_reader(name)
                    .map_err(|_| invalid("Invalid worksheet"))?;
                let mut headers = std::collections::HashMap::new();
                let mut header_row = None;
                let mut material =
                    std::collections::BTreeMap::<u32, serde_json::Map<String, Value>>::new();
                while let Some(cell) = reader
                    .next_cell()
                    .map_err(|_| invalid("Invalid spreadsheet cell"))?
                {
                    let (row, col) = cell.get_position();
                    let value = calamine::Data::from(cell.get_value().clone());
                    if row == *header_row.get_or_insert(row) {
                        headers.insert(col, value.to_string());
                    } else if let Some(key) = headers.get(&col) {
                        let v = match value {
                            calamine::Data::Int(v) => json!(v),
                            calamine::Data::Float(v) => json!(v),
                            calamine::Data::Bool(v) => json!(v),
                            calamine::Data::Empty => Value::Null,
                            v => json!(v.to_string()),
                        };
                        if !material.contains_key(&row) && rows.len() + material.len() >= MAX_ROWS {
                            return Err(limit_error());
                        }
                        material.entry(row).or_default().insert(key.clone(), v);
                    }
                }
                for (row, obj) in material {
                    // Excel worksheets have at most 1,048,576 rows.
                    rows.push(Row {
                        row: (index as i64) * 1_048_576 + i64::from(row) + 1,
                        material: Value::Object(obj),
                    });
                }
            }
        }
        "jsonl" => {
            for (i, line) in BufReader::new(file).lines().enumerate() {
                let line = line.map_err(|_| invalid("Expected UTF-8 JSONL"))?;
                if line.trim().is_empty() {
                    continue;
                }
                if rows.len() >= MAX_ROWS {
                    return Err(limit_error());
                }
                let line = if i == 0 {
                    line.trim_start_matches('\u{feff}')
                } else {
                    &line
                };
                rows.push(Row {
                    row: i as i64 + 1,
                    material: serde_json::from_str(line)
                        .map_err(|_| invalid(format!("Invalid JSON on line {}", i + 1)))?,
                });
            }
        }
        "text" => {
            let mut text = String::new();
            file.read_to_string(&mut text)
                .map_err(|_| invalid("Expected UTF-8 text"))?;
            let text = text.trim_start_matches('\u{feff}');
            for chunk in split_paste(text) {
                if rows.len() >= MAX_ROWS {
                    return Err(limit_error());
                }
                rows.push(Row {
                    row: rows.len() as i64 + 1,
                    material: json!(chunk),
                });
            }
        }
        _ => return Err(invalid("Unsupported import format")),
    }
    if rows.is_empty() {
        return Err(invalid("Import contains no rows"));
    }
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn parses_csv_jsonl_and_paste() {
        let csv = parse_rows(
            "csv",
            Cursor::new(b"input,expected\n\"multi\nline\",answer\nnext,ok\n"),
        )
        .unwrap();
        assert_eq!(csv[0].row, 2);
        assert_eq!(csv[1].row, 4);
        assert_eq!(csv[0].material["input"], "multi\nline");
        let rows = parse_rows(
            "jsonl",
            Cursor::new(b"\n{\"input\":null,\"expected\":false}\n"),
        )
        .unwrap();
        assert_eq!(rows[0].row, 2);
        assert_eq!(rows[0].material["expected"], false);
        assert_eq!(
            parse_rows("text", Cursor::new(b"two\nturns")).unwrap()[0].material,
            "two\nturns"
        );
    }

    #[test]
    fn paste_splits_on_dash_lines() {
        let rows = parse_rows("text", Cursor::new("a\n---\n\n ----- \r\nb\nc\n---\n")).unwrap();
        let chunks: Vec<_> = rows.iter().map(|r| (r.row, r.material.clone())).collect();
        assert_eq!(chunks, [(1, json!("a")), (2, json!("b\nc"))]);
        // Two dashes or dashes inside a line are content, not separators.
        assert_eq!(split_paste("x\n--\ny --- z"), ["x\n--\ny --- z"]);
        assert!(parse_rows("text", Cursor::new("---\n \n---")).is_err());
        let many = "q\n---\n".repeat(10_001);
        assert!(parse_rows("text", Cursor::new(many)).is_err());
    }

    #[test]
    fn grading_follows_shape_unless_chosen() {
        let long = json!("x".repeat(81));
        for (explicit, expected, choice) in [
            (None, json!("x".repeat(80)), "exact"),
            (None, long.clone(), "criteria"),
            (None, json!("two\nlines"), "criteria"),
            (None, json!(42), "exact"),
            (None, json!({"a":"x".repeat(200)}), "exact"),
            (None, Value::Null, "exact"),
            (Some(json!("")), long.clone(), "criteria"),
            (Some(json!("exact")), long.clone(), "exact"),
            (Some(json!("criteria")), json!(true), "criteria"),
        ] {
            assert_eq!(grading(explicit.as_ref(), &expected).unwrap(), choice);
        }
        for bad in [json!("Exact"), json!(1), json!(["exact"])] {
            assert!(grading(Some(&bad), &long).is_err());
        }
        let mut rows = vec![
            Row {
                row: 1,
                material: json!({"input":"q","expected":long}),
            },
            Row {
                row: 2,
                material: json!({"input":"q","expected":"a"}),
            },
            Row {
                row: 3,
                material: json!({"question":"q","answer":long}),
            },
        ];
        choose_grading(&mut rows).unwrap();
        assert_eq!(rows[0].material["grading"], "criteria");
        assert!(rows[1].material.get("grading").is_none());
        assert!(rows[2].material.get("grading").is_none());
        let mut bad = vec![Row {
            row: 9,
            material: json!({"grading":"fuzzy"}),
        }];
        assert!(
            choose_grading(&mut bad)
                .err()
                .unwrap()
                .2
                .starts_with("Row 9:")
        );
    }

    #[test]
    fn parse_limits_and_bom() {
        assert!(parse_rows("jsonl", Cursor::new("0\n".repeat(10001))).is_err());
        assert_eq!(
            parse_rows("jsonl", Cursor::new("\u{feff}42")).unwrap()[0].material,
            42
        );
        let err = parse_rows("csv", Cursor::new("one,two\n1,2\n3\n"))
            .err()
            .unwrap();
        assert!(err.2.contains("line 3"));
    }

    #[test]
    fn spreadsheet_preserves_cell_types_and_source_rows() {
        let rows = parse_rows(
            "xlsx",
            Cursor::new(include_bytes!(
                "../../../contracts/fixtures/learning-task-import.xlsx"
            )),
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].row, 5);
        assert_eq!(rows[0].material["input"].as_f64(), Some(42.0));
        assert_eq!(rows[0].material["expected"], true);
    }
}
