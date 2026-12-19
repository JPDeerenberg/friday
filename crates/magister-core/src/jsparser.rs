//! Authcode extraction ported from `MagisterPy/MagisterPy/jsparser.py`.
//!
//! The login page loads a JS bundle whose URL is in a `<script defer src=...>`
//! tag; that bundle contains an obfuscated authcode (two adjacent JSON arrays:
//! a char pool and an index list) right before the literal `"].map((function(t)"`.
//! Faithful port of the Python logic, but each failure stage reports *which*
//! stage failed so a Magister frontend redeploy shows up as a precise error
//! instead of a bare `AuthcodeError`.
//!
//! Proven against the live bundle: the Phase-0 spike harness extracted a
//! working authcode with this exact logic.

use thiserror::Error;

#[derive(Debug, Error)]
pub enum JsParserError {
    #[error("authcode marker not found in JS bundle")]
    MarkerNotFound,
    #[error("could not locate the two obfuscation arrays before the marker")]
    ArraysNotFound,
    #[error("obfuscation arrays are not valid JSON string lists: {0}")]
    InvalidArrays(String),
    #[error("index list contains a non-integer entry")]
    InvalidIndex,
    #[error("index {0} out of range for char pool of length {1}")]
    IndexOutOfRange(usize, usize),
}

/// Right-to-left nth occurrence of `sub` in `s` (Python `rfind` loop).
fn rfind_nth(s: &str, sub: &str, n: usize) -> Option<usize> {
    let mut idx = s.len();
    let mut found = None;
    for _ in 0..n {
        let found_at = s[..idx].rfind(sub)?;
        found = Some(found_at);
        idx = found_at;
    }
    found
}

fn is_ident_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '$'
}

fn extract_authcode_legacy(js: &str) -> Result<String, JsParserError> {
    const MARKER: &str = "].map((function(t)";
    const WINDOW: usize = 200;

    let marker_at = js.find(MARKER).ok_or(JsParserError::MarkerNotFound)?;
    // `+1` keeps the closing `]` of the second array, mirroring the Python slice.
    let end = marker_at + 1;
    let start = end.saturating_sub(WINDOW);
    let window = &js[start..end];

    let arrays_at = rfind_nth(window, "[", 2).ok_or(JsParserError::ArraysNotFound)?;
    let mut slice = &window[arrays_at..];

    // Collect the first two `[...]` JSON lists in order.
    let mut lists: Vec<Vec<String>> = Vec::new();
    while lists.len() < 2 {
        let open = slice.find('[').ok_or(JsParserError::ArraysNotFound)?;
        let rest = &slice[open..];
        let close = rest.find(']').ok_or(JsParserError::ArraysNotFound)?;
        let candidate = &rest[..=close];
        let parsed: Vec<String> = serde_json::from_str(candidate)
            .map_err(|e| JsParserError::InvalidArrays(e.to_string()))?;
        lists.push(parsed);
        slice = &rest[close + 1..];
    }

    let (pool, indices) = (&lists[0], &lists[1]);
    let mut authcode = String::new();
    for raw in indices {
        let i: usize = raw.parse().map_err(|_| JsParserError::InvalidIndex)?;
        let ch = pool
            .get(i)
            .ok_or(JsParserError::IndexOutOfRange(i, pool.len()))?;
        authcode.push_str(ch);
    }
    Ok(authcode)
}

fn read_js_string(literal: &str) -> Option<String> {
    let mut chars = literal.chars();
    let quote = chars.next()?;
    if quote != '`' && quote != '\'' && quote != '"' {
        return None;
    }
    let mut out = String::new();
    let mut escaped = false;
    for ch in chars {
        if escaped {
            out.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == quote {
            return Some(out);
        }
        out.push(ch);
    }
    None
}

fn find_quoted_literal_at(s: &str, quote_pos: usize) -> Option<(&str, usize)> {
    let bytes = s.as_bytes();
    let quote = *bytes.get(quote_pos)?;
    if quote != b'`' && quote != b'\'' && quote != b'"' {
        return None;
    }
    let mut escaped = false;
    let mut i = quote_pos + 1;
    while i < bytes.len() {
        let b = bytes[i];
        if escaped {
            escaped = false;
        } else if b == b'\\' {
            escaped = true;
        } else if b == quote {
            let content = &s[quote_pos..=i];
            return Some((content, i));
        }
        i += 1;
    }
    None
}

fn parse_bracket_list(s: &str, open: usize) -> Option<(&str, usize)> {
    if s.as_bytes().get(open) != Some(&b'[') {
        return None;
    }
    let mut depth = 0usize;
    let bytes = s.as_bytes();
    let mut i = open;
    let mut quote: Option<u8> = None;
    let mut escaped = false;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == q {
                quote = None;
            }
        } else {
            match b {
                b'`' | b'\'' | b'"' => quote = Some(b),
                b'[' => depth += 1,
                b']' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return Some((&s[open..=i], i));
                    }
                }
                _ => {}
            }
        }
        i += 1;
    }
    None
}

fn authcode_array_var(js: &str) -> Option<&str> {
    let needle = "authCode";
    let mut from = 0usize;
    while let Some(rel) = js[from..].find(needle) {
        let pos = from + rel;
        let before_quote = pos.checked_sub(1)?;
        let q = *js.as_bytes().get(before_quote)?;
        if q != b'`' && q != b'\'' && q != b'"' {
            from = pos + needle.len();
            continue;
        }
        let after = &js[pos + needle.len()..];
        if !after.starts_with(q as char) {
            from = pos + needle.len();
            continue;
        }
        let after_close = after[1..].trim_start();
        if !after_close.starts_with(']') {
            from = pos + needle.len();
            continue;
        }
        let before = js[..before_quote].trim_end();
        let Some(before_bracket) = before.strip_suffix('[') else {
            from = pos + needle.len();
            continue;
        };
        let before_eq = before_bracket.trim_end();
        let Some(before_assign) = before_eq.strip_suffix('=') else {
            from = pos + needle.len();
            continue;
        };
        let candidate = before_assign.trim_end();
        if candidate.ends_with('=')
            || candidate.ends_with('!')
            || candidate.ends_with('<')
            || candidate.ends_with('>')
        {
            from = pos + needle.len();
            continue;
        }
        let var_end = candidate.len();
        let mut var_start = var_end;
        while var_start > 0 {
            let ch = candidate[..var_start].chars().next_back()?;
            if is_ident_char(ch) {
                var_start -= ch.len_utf8();
            } else {
                break;
            }
        }
        if var_start < var_end {
            return candidate.get(var_start..var_end);
        }
        from = pos + needle.len();
    }
    None
}

fn find_matching_brace(s: &str, open: usize) -> Option<usize> {
    if s.as_bytes().get(open) != Some(&b'{') {
        return None;
    }
    let mut depth = 0usize;
    let mut quote: Option<u8> = None;
    let mut escaped = false;
    for (offset, b) in s.as_bytes()[open..].iter().copied().enumerate() {
        let i = open + offset;
        if let Some(q) = quote {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == q {
                quote = None;
            }
        } else {
            match b {
                b'`' | b'\'' | b'"' => quote = Some(b),
                b'{' => depth += 1,
                b'}' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return Some(i);
                    }
                }
                _ => {}
            }
        }
    }
    None
}

fn find_authcode_function<'a>(js: &'a str, array_var: &str) -> Option<&'a str> {
    let needle = format!("[{array_var}[0]]=");
    let mut from = 0usize;
    while let Some(rel) = js[from..].find(&needle) {
        let rhs_start = from + rel + needle.len();
        let rhs = js[rhs_start..].trim_start();
        let end = rhs
            .char_indices()
            .find(|(_, c)| !is_ident_char(*c))
            .map(|(i, _)| i)
            .unwrap_or(rhs.len());
        if end > 0 && rhs[end..].trim_start().starts_with('(') {
            return Some(&rhs[..end]);
        }
        from = rhs_start;
    }
    None
}

fn string_assignment_value(js: &str, name: &str) -> Result<String, JsParserError> {
    let mut values = Vec::new();
    let mut from = 0usize;
    while let Some(rel) = js[from..].find(name) {
        let pos = from + rel;
        if pos > 0 {
            if let Some(prev) = js[..pos].chars().next_back() {
                if is_ident_char(prev) {
                    from = pos + name.len();
                    continue;
                }
            }
        }
        let after_name = &js[pos + name.len()..];
        if after_name
            .chars()
            .next()
            .map(is_ident_char)
            .unwrap_or(false)
        {
            from = pos + name.len();
            continue;
        }
        let trimmed = after_name.trim_start();
        if !trimmed.starts_with('=') || trimmed.starts_with("==") || trimmed.starts_with("=>") {
            from = pos + name.len();
            continue;
        }
        let after_eq = trimmed[1..].trim_start();
        if let Some((literal, _)) = find_quoted_literal_at(after_eq, 0) {
            if let Some(value) = read_js_string(literal) {
                if !value.contains("${") {
                    values.push(value);
                }
            }
        }
        from = pos + name.len();
    }
    values.sort();
    values.dedup();
    match values.len() {
        0 => Err(JsParserError::InvalidArrays(format!(
            "missing constant {name}"
        ))),
        1 => Ok(values.remove(0)),
        _ => Err(JsParserError::InvalidArrays(format!(
            "ambiguous constant {name}"
        ))),
    }
}

fn extract_authcode_from_constants(js: &str) -> Result<String, JsParserError> {
    let array_var = authcode_array_var(js).ok_or(JsParserError::MarkerNotFound)?;
    let func_name = find_authcode_function(js, array_var).ok_or(JsParserError::MarkerNotFound)?;
    let def_needle = format!("function {func_name}(");
    let def_at = js.find(&def_needle).ok_or(JsParserError::MarkerNotFound)?;
    let open_paren = def_at + def_needle.len() - 1;
    let close_paren_rel = js[open_paren..]
        .find(')')
        .ok_or(JsParserError::MarkerNotFound)?;
    let brace_rel = js[open_paren + close_paren_rel + 1..]
        .find('{')
        .ok_or(JsParserError::MarkerNotFound)?;
    let open_brace = open_paren + close_paren_rel + 1 + brace_rel;
    let close_brace = find_matching_brace(js, open_brace).ok_or(JsParserError::MarkerNotFound)?;
    let body = &js[open_brace + 1..close_brace];

    let return_at = body.find("return").ok_or(JsParserError::MarkerNotFound)?;
    let eq_at = body[..return_at]
        .find('=')
        .ok_or(JsParserError::MarkerNotFound)?;
    let vars_open = body[eq_at + 1..]
        .find('[')
        .map(|rel| eq_at + 1 + rel)
        .ok_or(JsParserError::MarkerNotFound)?;
    let (vars_slice, vars_end) =
        parse_bracket_list(body, vars_open).ok_or(JsParserError::MarkerNotFound)?;
    let var_names: Vec<&str> = vars_slice[1..vars_slice.len() - 1]
        .split(',')
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .collect();
    if var_names.is_empty() {
        return Err(JsParserError::ArraysNotFound);
    }

    let indices_open = body[return_at + "return".len()..]
        .find('[')
        .map(|rel| return_at + "return".len() + rel)
        .ok_or(JsParserError::MarkerNotFound)?;
    if indices_open < vars_end {
        return Err(JsParserError::ArraysNotFound);
    }
    let (indices_slice, _) =
        parse_bracket_list(body, indices_open).ok_or(JsParserError::MarkerNotFound)?;
    let indices_text = &indices_slice[1..indices_slice.len() - 1];
    let mut authcode = String::new();
    for raw_piece in indices_text.split(',') {
        let piece = raw_piece.trim();
        let unquoted = piece
            .strip_prefix('`')
            .and_then(|p| p.strip_suffix('`'))
            .or_else(|| piece.strip_prefix('\'').and_then(|p| p.strip_suffix('\'')))
            .or_else(|| piece.strip_prefix('"').and_then(|p| p.strip_suffix('"')))
            .unwrap_or(piece);
        let index: usize = unquoted.parse().map_err(|_| JsParserError::InvalidIndex)?;
        let name = var_names
            .get(index)
            .ok_or(JsParserError::IndexOutOfRange(index, var_names.len()))?;
        let value = string_assignment_value(js, name)?;
        authcode.push_str(&value);
    }
    Ok(authcode)
}

/// Extract the dynamic authcode from the full text of the login JS bundle.
///
/// Supports both the legacy obfuscated char-pool/index-array bundle and the
/// newer minified bundle where the `authCode` value is assembled from string
/// constants (`let e=[...]; return [indices].map(t=>e[t]).join("")`).
pub fn extract_authcode(js: &str) -> Result<String, JsParserError> {
    match extract_authcode_legacy(js) {
        Ok(value) => Ok(value),
        Err(JsParserError::MarkerNotFound) => extract_authcode_from_constants(js),
        Err(error) => Err(error),
    }
}

/// Find the `src` of the login JS bundle in the login HTML.
/// Supports `<script defer ...>` (legacy) and ES module script tags.
/// String scan only — no HTML parser dependency.
pub fn extract_defer_script_src(html: &str) -> Option<String> {
    let mut fallback = None;
    for tag in html.split("<script") {
        let end = match tag.find('>') {
            Some(end) => end,
            None => continue,
        };
        let head = &tag[..end];
        let src_at = match head.find("src=") {
            Some(at) => at,
            None => continue,
        };
        let after = head[src_at + 4..].trim_start();
        let quote = match after.chars().next() {
            Some(q) if q == '"' || q == '\'' => q,
            _ => continue,
        };
        let rest = &after[1..];
        let close = match rest.find(quote) {
            Some(close) => close,
            None => continue,
        };
        let src = rest[..close].to_string();
        let is_defer = head.contains("defer");
        let is_module = head.contains("type=\"module\"")
            || head.contains("type='module'")
            || head.contains("type=module");
        if is_defer || is_module {
            return Some(src);
        }
        if fallback.is_none() && (src.ends_with(".js") || src.contains(".js?")) {
            fallback = Some(src);
        }
    }
    fallback
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_authcode_from_synthetic_bundle() {
        let js = r#"var x=1;["q","w","e"]["2","0","1"]].map((function(t){return t})"#;
        assert_eq!(extract_authcode(js).unwrap(), "eqw");
    }

    #[test]
    fn reports_missing_marker() {
        assert!(matches!(
            extract_authcode("var x = 1;"),
            Err(JsParserError::MarkerNotFound)
        ));
    }

    #[test]
    fn extracts_authcode_from_split_constants_bundle() {
        let js = r#"
            var gi=`8eb985`,Bl=`0c4a`,Rl=`52d80a`,Ul=`034d7d85`;
            var Hl=[`authCode`];
            function Wl(){let e=[Ul,gi,Rl,Bl];return[`1`,`2`].map(t=>e[parseInt(t)||0]).join(``)}
            function post(){let n={};n[Hl[0]]=Wl();return n}
        "#;
        assert_eq!(extract_authcode(js).unwrap(), "8eb98552d80a");
    }

    #[test]
    fn extracts_module_and_defer_script_src() {
        let defer =
            r#"<html><head><script defer="defer" src="login-abc123.js"></script></head></html>"#;
        assert_eq!(
            extract_defer_script_src(defer).as_deref(),
            Some("login-abc123.js")
        );
        let module = r#"<html><head><script type="module" crossorigin onerror="x()" src="/js/account-123.js"></script></head></html>"#;
        assert_eq!(
            extract_defer_script_src(module).as_deref(),
            Some("/js/account-123.js")
        );
        assert_eq!(extract_defer_script_src("<html></html>"), None);
    }
}
