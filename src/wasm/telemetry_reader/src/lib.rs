//! Render-path telemetry reader compiled to WebAssembly.
//! Combines FlatBuffers / Cap'n Proto render-path readers (spike, ADR-014)
//! with the zero-allocation telemetry frame reader (ISP-032).

#![cfg_attr(not(test), no_std)]
#![allow(static_mut_refs)]

#[cfg(all(not(test), target_arch = "wasm32"))]
use core::panic::PanicInfo;

#[cfg(all(not(test), target_arch = "wasm32"))]
#[panic_handler]
fn panic(_: &PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// ===========================================================================
// ISP-032 Telemetry Frame Reader
// ===========================================================================

const MAGIC: u32 = 0x4845_4C50;
/// Wire schema version for telemetry frames and the ADR-014 formats.
const SCHEMA_VERSION: u32 = 1;
const VERSION: u8 = SCHEMA_VERSION as u8;
const FRAME_BYTES: usize = 40;
/// Surge capacity: 8,192 frames (p99 field size x 2) fits in one staged batch.
const MAX_FRAMES: usize = 8192;
const INPUT_CAP: usize = MAX_FRAMES * FRAME_BYTES;
const OUTPUT_LEN: usize = MAX_FRAMES * 8;

static mut INPUT: [u8; INPUT_CAP] = [0; INPUT_CAP];
static mut OUTPUT: [f64; OUTPUT_LEN] = [0.0; OUTPUT_LEN];
static mut LAST_SCHEMA_VERSION: u32 = 0;

#[inline]
fn bad_version(got: u32) -> i32 {
    unsafe { LAST_SCHEMA_VERSION = got };
    -3
}

/// Schema version observed by the last `-3` rejection (telemetry `got` field).
#[no_mangle]
pub extern "C" fn last_schema_version() -> u32 {
    unsafe { LAST_SCHEMA_VERSION }
}

/// Reports the mandatory wire schema version to the loader/worker handshake.
#[no_mangle]
pub extern "C" fn schema_version() -> u32 {
    SCHEMA_VERSION
}

#[no_mangle]
pub extern "C" fn input_ptr() -> *const u8 {
    core::ptr::addr_of!(INPUT).cast::<u8>()
}

#[no_mangle]
pub extern "C" fn input_cap() -> usize {
    INPUT_CAP
}

#[no_mangle]
pub extern "C" fn output_ptr() -> *const f64 {
    core::ptr::addr_of!(OUTPUT).cast::<f64>()
}

#[no_mangle]
pub extern "C" fn output_cap() -> usize {
    MAX_FRAMES
}

#[inline]
fn read_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

#[inline]
fn read_f64(bytes: &[u8], offset: usize) -> f64 {
    f64::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
        bytes[offset + 4],
        bytes[offset + 5],
        bytes[offset + 6],
        bytes[offset + 7],
    ])
}

#[inline]
fn read_f32(bytes: &[u8], offset: usize) -> f32 {
    f32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

#[inline]
fn parse_one(input: &[u8], offset: usize, out: &mut [f64]) -> i32 {
    if offset + FRAME_BYTES > input.len() {
        return -1;
    }
    let frame = &input[offset..offset + FRAME_BYTES];

    if read_u32(frame, 0) != MAGIC {
        return -2;
    }
    if frame[4] != VERSION {
        return bad_version(frame[4] as u32);
    }

    let kind = frame[5];
    if !(1..=5).contains(&kind) {
        return -4;
    }

    let priority = frame[6];
    if priority > 2 {
        return -5;
    }

    let flags = frame[7];
    let seq = read_u32(frame, 8);
    let ts = read_f64(frame, 12);
    let lat = read_f64(frame, 20);
    let lng = read_f64(frame, 28);
    let accuracy = read_f32(frame, 36);

    if !ts.is_finite() || !lat.is_finite() || !lng.is_finite() || !accuracy.is_finite() {
        return -6;
    }
    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lng) {
        return -7;
    }

    out[0] = seq as f64;
    out[1] = ts;
    out[2] = lat;
    out[3] = lng;
    out[4] = accuracy as f64;
    out[5] = kind as f64;
    out[6] = priority as f64;
    out[7] = flags as f64;
    0
}

/// Parse the staged batch. Returns the number of frames on success, or a
/// negative status code on the first invalid frame.
#[no_mangle]
pub extern "C" fn parse_batch(len: usize, count: usize) -> i32 {
    if count == 0 || count > MAX_FRAMES || len < count * FRAME_BYTES || len > INPUT_CAP {
        return -1;
    }

    let input: &[u8] = unsafe { core::slice::from_raw_parts(INPUT.as_ptr(), len) };
    let output: &mut [f64] = unsafe { core::slice::from_raw_parts_mut(OUTPUT.as_mut_ptr(), OUTPUT_LEN) };

    for index in 0..count {
        let out = &mut output[index * 8..index * 8 + 8];
        let status = parse_one(input, index * FRAME_BYTES, out);
        if status != 0 {
            return status;
        }
    }
    count as i32
}

/// Single-frame compatibility entry point (used by parity tests).
#[no_mangle]
pub extern "C" fn parse_frame(len: usize) -> i32 {
    let parsed = parse_batch(len, 1);
    if parsed == 1 {
        0
    } else {
        parsed
    }
}

// ===========================================================================
// ADR-014 FlatBuffers & Cap'n Proto Render-Path Readers
// ===========================================================================

static mut NEEDED: u32 = 0;

/// Capacity required by the last call that returned -2.
#[no_mangle]
pub extern "C" fn needed() -> u32 {
    unsafe { NEEDED }
}

#[inline(always)]
fn u16_at(b: &[u8], at: usize) -> Option<u16> {
    let s = b.get(at..at.checked_add(2)?)?;
    Some(u16::from_le_bytes([s[0], s[1]]))
}

#[inline(always)]
fn u32_at(b: &[u8], at: usize) -> Option<u32> {
    let s = b.get(at..at.checked_add(4)?)?;
    Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

#[inline(always)]
fn i32_at(b: &[u8], at: usize) -> Option<i32> {
    u32_at(b, at).map(|v| v as i32)
}

#[inline(always)]
fn u8_at(b: &[u8], at: usize) -> Option<u8> {
    b.get(at).copied()
}

struct Out {
    id: *mut u32,
    lat: *mut i32,
    lng: *mut i32,
    heading: *mut u16,
    kind: *mut u8,
    status: *mut u8,
}

impl Out {
    unsafe fn new(base: *mut u8, cap: usize) -> Out {
        Out {
            id: base as *mut u32,
            lat: base.add(4 * cap) as *mut i32,
            lng: base.add(8 * cap) as *mut i32,
            heading: base.add(12 * cap) as *mut u16,
            kind: base.add(14 * cap),
            status: base.add(15 * cap),
        }
    }

    #[inline(always)]
    unsafe fn write(&self, i: usize, id: u32, kind: u8, status: u8, lat: i32, lng: i32, heading: u16) {
        *self.id.add(i) = id;
        *self.kind.add(i) = kind;
        *self.status.add(i) = status;
        *self.lat.add(i) = lat;
        *self.lng.add(i) = lng;
        *self.heading.add(i) = heading;
    }
}

fn finish(r: Option<i32>) -> i32 {
    r.unwrap_or(-1)
}

// ---------------------------------------------------------------------------
// FlatBuffers (src/schemas/telemetry.fbs)

// vtable slots: 4 + 2 * field id
/// TelemetryFrame schema_version slot: 4 + 2 * field id (id 3).
const VT_FRAME_SCHEMA_VERSION: usize = 10;
const VT_ID: usize = 4;
const VT_KIND: usize = 6;
const VT_STATUS: usize = 8;
const VT_LAT: usize = 12;
const VT_LNG: usize = 14;
const VT_HEADING: usize = 16;

#[inline(always)]
fn vt_field(b: &[u8], vt: usize, size: u16, slot: usize) -> Option<usize> {
    Some(if slot < size as usize { u16_at(b, vt + slot)? as usize } else { 0 })
}

#[inline(always)]
fn table_vtable(b: &[u8], table: usize) -> Option<usize> {
    let soff = i32_at(b, table)? as isize;
    usize::try_from(table as isize - soff).ok()
}

fn fb(b: &[u8], out: *mut u8, cap: usize) -> Option<i32> {
    let root = u32_at(b, 0)? as usize;
    let rvt = table_vtable(b, root)?;
    let rsize = u16_at(b, rvt)?;
    let schema_slot = vt_field(b, rvt, rsize, VT_FRAME_SCHEMA_VERSION)?;
    let schema_version = if schema_slot != 0 { u32_at(b, root + schema_slot)? } else { 0 };
    if schema_version != SCHEMA_VERSION {
        return Some(bad_version(schema_version));
    }
    let objects = vt_field(b, rvt, rsize, 8)?;
    if objects == 0 {
        return Some(0);
    }
    let slot = root + objects;
    let vec = slot.checked_add(u32_at(b, slot)? as usize)?;
    let n = u32_at(b, vec)? as usize;
    if n > cap {
        unsafe { NEEDED = n as u32 };
        return Some(-2);
    }
    let o = unsafe { Out::new(out, cap) };
    // The encoder shares vtables between objects; resolve each one once.
    let mut last_vt = usize::MAX;
    let (mut f_id, mut f_kind, mut f_status, mut f_lat, mut f_lng, mut f_heading) = (0, 0, 0, 0, 0, 0);
    for i in 0..n {
        let s = vec + 4 + i * 4;
        let t = s.checked_add(u32_at(b, s)? as usize)?;
        let vt = table_vtable(b, t)?;
        if vt != last_vt {
            let size = u16_at(b, vt)?;
            f_id = vt_field(b, vt, size, VT_ID)?;
            f_kind = vt_field(b, vt, size, VT_KIND)?;
            f_status = vt_field(b, vt, size, VT_STATUS)?;
            f_lat = vt_field(b, vt, size, VT_LAT)?;
            f_lng = vt_field(b, vt, size, VT_LNG)?;
            f_heading = vt_field(b, vt, size, VT_HEADING)?;
            last_vt = vt;
        }
        let id = if f_id != 0 { u32_at(b, t + f_id)? } else { 0 };
        let kind = if f_kind != 0 { u8_at(b, t + f_kind)? } else { 0 };
        let status = if f_status != 0 { u8_at(b, t + f_status)? } else { 0 };
        let lat = if f_lat != 0 { i32_at(b, t + f_lat)? } else { 0 };
        let lng = if f_lng != 0 { i32_at(b, t + f_lng)? } else { 0 };
        let heading = if f_heading != 0 { u16_at(b, t + f_heading)? } else { 0 };
        unsafe { o.write(i, id, kind, status, lat, lng, heading) };
    }
    Some(n as i32)
}

#[no_mangle]
pub extern "C" fn fb_positions(input: *const u8, len: usize, out: *mut u8, cap: usize) -> i32 {
    let b = unsafe { core::slice::from_raw_parts(input, len) };
    finish(fb(b, out, cap))
}

// ---------------------------------------------------------------------------
// Cap'n Proto (src/schemas/telemetry.capnp), unpacked, up to 64 segments.

const CP_ID: usize = 0;
const CP_LAT: usize = 4;
const CP_LNG: usize = 8;
const CP_HEADING: usize = 20;
const CP_KIND: usize = 32;
const CP_STATUS: usize = 34;
const MAX_SEGMENTS: usize = 64;

/// Follows a (possibly far / double-far) pointer. Returns the content byte
/// position and the (lo, hi) words describing it.
fn cp_resolve(b: &[u8], segs: &[usize], at: usize) -> Option<(usize, u32, u32)> {
    let lo = u32_at(b, at)?;
    let hi = u32_at(b, at + 4)?;
    if lo == 0 && hi == 0 {
        return None;
    }
    let near = |p: usize, lo: u32| -> Option<usize> {
        usize::try_from(p as isize + 8 + ((lo as i32) >> 2) as isize * 8).ok()
    };
    if lo & 3 != 2 {
        return Some((near(at, lo)?, lo, hi));
    }
    let seg = *segs.get(hi as usize)?;
    let pad = seg + (lo >> 3) as usize * 8;
    if lo & 4 == 0 {
        let plo = u32_at(b, pad)?;
        if plo & 3 == 2 {
            return None;
        }
        return Some((near(pad, plo)?, plo, u32_at(b, pad + 4)?));
    }
    let flo = u32_at(b, pad)?;
    let cseg = *segs.get(u32_at(b, pad + 4)? as usize)?;
    if flo & 7 != 2 {
        return None;
    }
    Some((cseg + (flo >> 3) as usize * 8, u32_at(b, pad + 8)?, u32_at(b, pad + 12)?))
}

fn capnp(b: &[u8], out: *mut u8, cap: usize) -> Option<i32> {
    let seg_count = u32_at(b, 0)? as usize + 1;
    if seg_count > MAX_SEGMENTS {
        return None;
    }
    let mut segs = [0usize; MAX_SEGMENTS];
    let mut at = (4 + 4 * seg_count + 7) & !7;
    for (i, s) in segs.iter_mut().enumerate().take(seg_count) {
        *s = at;
        at = at.checked_add(u32_at(b, 4 + 4 * i)? as usize * 8)?;
    }
    if at > b.len() {
        return None;
    }
    let segs = &segs[..seg_count];
    let (frame, rlo, rhi) = cp_resolve(b, segs, segs[0])?;
    if rlo & 3 != 0 {
        return None;
    }
    let data_bytes = (rhi & 0xffff) as usize * 8;
    if data_bytes < 8 {
        return Some(bad_version(0));
    }
    let schema_version = u32_at(b, frame + 4)?;
    if schema_version != SCHEMA_VERSION {
        return Some(bad_version(schema_version));
    }
    if rhi >> 16 == 0 {
        return Some(0);
    }
    let (tag, llo, lhi) = match cp_resolve(b, segs, frame + data_bytes) {
        Some(r) => r,
        None => return Some(0),
    };
    if llo & 3 != 1 || lhi & 7 != 7 {
        return None;
    }
    let n = (u32_at(b, tag)? >> 2) as usize;
    let tag_hi = u32_at(b, tag + 4)?;
    let elem_data = (tag_hi & 0xffff) as usize * 8;
    let stride = elem_data + (tag_hi >> 16) as usize * 8;
    if n.checked_mul(stride)? > (lhi >> 3) as usize * 8 {
        return None;
    }
    if n > cap {
        unsafe { NEEDED = n as u32 };
        return Some(-2);
    }
    let o = unsafe { Out::new(out, cap) };
    let field = |s: usize, off: usize, size: usize| off + size <= elem_data && s + off + size <= b.len();
    let mut s = tag + 8;
    for i in 0..n {
        let id = if field(s, CP_ID, 4) { u32_at(b, s + CP_ID)? } else { 0 };
        let lat = if field(s, CP_LAT, 4) { i32_at(b, s + CP_LAT)? } else { 0 };
        let lng = if field(s, CP_LNG, 4) { i32_at(b, s + CP_LNG)? } else { 0 };
        let heading = if field(s, CP_HEADING, 2) { u16_at(b, s + CP_HEADING)? } else { 0 };
        let kind = if field(s, CP_KIND, 2) { u16_at(b, s + CP_KIND)? as u8 } else { 0 };
        let status = if field(s, CP_STATUS, 2) { u16_at(b, s + CP_STATUS)? as u8 } else { 0 };
        unsafe { o.write(i, id, kind, status, lat, lng, heading) };
        s += stride;
    }
    Some(n as i32)
}

#[no_mangle]
pub extern "C" fn capnp_positions(input: *const u8, len: usize, out: *mut u8, cap: usize) -> i32 {
    let b = unsafe { core::slice::from_raw_parts(input, len) };
    finish(capnp(b, out, cap))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CORPUS: &str = include_str!("../../../../test/fixtures/binary-conformance-corpus.tsv");

    /// The exported readers use static input/output buffers mirroring the
    /// single-instance WASM module; serialise tests that touch them.
    static TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn hex_decode(hex: &str) -> Vec<u8> {
        let bytes = hex.as_bytes();
        assert_eq!(bytes.len() % 2, 0, "hex length must be even");
        let nibble = |b: u8| -> u8 {
            match b {
                b'0'..=b'9' => b - b'0',
                b'a'..=b'f' => b - b'a' + 10,
                b'A'..=b'F' => b - b'A' + 10,
                _ => panic!("invalid hex digit"),
            }
        };
        (0..bytes.len() / 2)
            .map(|i| (nibble(bytes[i * 2]) << 4) | nibble(bytes[i * 2 + 1]))
            .collect()
    }

    fn hex_u64(bytes: &[u8]) -> String {
        let mut s = String::new();
        for b in bytes {
            s.push_str(&format!("{:02x}", b));
        }
        s
    }

    fn kind_name(kind: u8) -> &'static str {
        match kind {
            1 => "location",
            2 => "beacon",
            3 => "heartbeat",
            4 => "dispatch_ack",
            5 => "dispatch_update",
            _ => "unknown",
        }
    }

    fn priority_name(kind: u8, declared: u8, flags: u8) -> &'static str {
        if flags & 1 != 0 || kind == 4 || kind == 5 {
            return "critical";
        }
        if kind == 3 {
            return "heartbeat";
        }
        match declared {
            0 => "heartbeat",
            1 => "normal",
            2 => "critical",
            _ => "normal",
        }
    }

    fn format_positions(out: &[u8], cap: usize, count: usize) -> String {
        let mut s = String::from(&format!("{}|", count));
        for i in 0..count {
            if i > 0 {
                s.push(';');
            }
            let id = u32::from_le_bytes([
                out[i * 4],
                out[i * 4 + 1],
                out[i * 4 + 2],
                out[i * 4 + 3],
            ]);
            let lat_off = 4 * cap + i * 4;
            let lat = i32::from_le_bytes([
                out[lat_off],
                out[lat_off + 1],
                out[lat_off + 2],
                out[lat_off + 3],
            ]);
            let lng_off = 8 * cap + i * 4;
            let lng = i32::from_le_bytes([
                out[lng_off],
                out[lng_off + 1],
                out[lng_off + 2],
                out[lng_off + 3],
            ]);
            let heading_off = 12 * cap + i * 2;
            let heading = u16::from_le_bytes([out[heading_off], out[heading_off + 1]]);
            let kind = out[14 * cap + i];
            let status = out[15 * cap + i];
            s.push_str(&format!(
                "{},{},{},{},{},{}",
                id, kind, status, lat, lng, heading
            ));
        }
        s
    }

    fn parse_single_frame(bytes: &[u8]) -> i32 {
        assert!(bytes.len() <= INPUT_CAP);
        unsafe {
            INPUT[..bytes.len()].copy_from_slice(bytes);
        }
        parse_frame(bytes.len())
    }

    fn verify_frame_vector(name: &str, bytes: &[u8], expected_status: &str, expected_frame: &str) {
        let status = parse_single_frame(bytes);
        if expected_status == "ok" {
            assert_eq!(status, 0, "{}: expected ok, got {}", name, status);
            let out = unsafe { &OUTPUT[0..8] };
            let canonical = format!(
                "{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
                1u32,
                out[5] as u32,
                priority_name(out[5] as u8, out[6] as u8, out[7] as u8),
                out[7] as u32,
                out[0] as u32,
                format!("{:016x}", out[1].to_bits()),
                format!("{:016x}", out[2].to_bits()),
                format!("{:016x}", out[3].to_bits()),
                format!("{:08x}", (out[4] as f32).to_bits()),
                kind_name(out[5] as u8),
            );
            assert_eq!(canonical, expected_frame, "{}: frame decode mismatch", name);
            return;
        }
        if let Some(got) = expected_status.strip_prefix("bad_version:") {
            assert_eq!(status, -3, "{}: expected bad_version (-3), got {}", name, status);
            if got != "null" {
                let wanted: u32 = got.parse().expect("numeric schema version");
                assert_eq!(
                    last_schema_version(),
                    wanted,
                    "{}: last_schema_version mismatch",
                    name
                );
            }
            return;
        }
        let classified = match status {
            -1 => "truncated",
            -2 => "bad_magic",
            -4 => "bad_kind",
            -5 => "bad_priority",
            -6 => "non_finite",
            -7 => "bad_coordinates",
            _ => "malformed",
        };
        assert_eq!(
            classified, expected_status,
            "{}: expected {}, got status {}",
            name, expected_status, status
        );
    }

    fn verify_positions_vector(name: &str, format: &str, bytes: &[u8], expected_status: &str, expected_positions: &str) {
        const CAP: usize = 256;
        let mut out = vec![0u8; CAP * 16];
        let status = if format == "flatbuffers" {
            fb_positions(bytes.as_ptr(), bytes.len(), out.as_mut_ptr(), CAP)
        } else {
            capnp_positions(bytes.as_ptr(), bytes.len(), out.as_mut_ptr(), CAP)
        };
        if expected_status == "ok" {
            assert!(status >= 0, "{}: expected ok, got status {}", name, status);
            let canonical = format_positions(&out, CAP, status as usize);
            assert_eq!(canonical, expected_positions, "{}: positions mismatch", name);
            return;
        }
        if let Some(got) = expected_status.strip_prefix("bad_version:") {
            assert_eq!(status, -3, "{}: expected bad_version (-3), got {}", name, status);
            if got != "null" {
                let wanted: u32 = got.parse().expect("numeric schema version");
                assert_eq!(
                    last_schema_version(),
                    wanted,
                    "{}: last_schema_version mismatch",
                    name
                );
            }
            return;
        }
        assert!(
            status < 0 && status != -3,
            "{}: expected malformed error, got status {}",
            name,
            status
        );
    }

    #[test]
    fn frozen_corpus_parity() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut checked = 0usize;
        let mut vectors = 0usize;
        let mut fuzz = 0usize;
        for line in CORPUS.lines() {
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let fields: Vec<&str> = line.split('\t').collect();
            assert!(fields.len() >= 8, "malformed corpus line: {}", line);
            let name = fields[0];
            let format = fields[1];
            let bytes = hex_decode(fields[2]);
            let group = fields[4];
            let status = fields[5];
            let expected_positions = fields[6];
            let expected_frame = fields[7];
            // Rust native has frame, FlatBuffers and Cap'n Proto readers.
            if format == "protobuf" {
                continue;
            }
            if group == "fuzz" {
                fuzz += 1;
            } else {
                vectors += 1;
            }
            match format {
                "frame" => verify_frame_vector(name, &bytes, status, expected_frame),
                "flatbuffers" | "capnp" => verify_positions_vector(
                    name,
                    format,
                    &bytes,
                    status,
                    expected_positions,
                ),
                other => panic!("unknown format {}", other),
            }
            checked += 1;
        }
        assert!(checked >= 45, "corpus too small: {} applicable vectors", checked);
        assert!(fuzz >= 15, "fuzz corpus too small: {}", fuzz);
        assert!(vectors >= 15, "base corpus too small: {}", vectors);
    }

    #[test]
    fn exports_and_schema_handshake() {
        assert_eq!(schema_version(), SCHEMA_VERSION);
        assert_eq!(input_cap(), MAX_FRAMES * FRAME_BYTES);
        assert_eq!(output_cap(), MAX_FRAMES);
        assert_eq!(MAX_FRAMES, 8192);
    }

    #[test]
    fn surge_batch_of_8192_frames_decodes_without_trap() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let count = MAX_FRAMES;
        let len = count * FRAME_BYTES;
        for i in 0..count {
            let at = i * FRAME_BYTES;
            let kind = (i % 5 + 1) as u8;
            let priority = (i % 3) as u8;
            let seq = i as u32;
            let ts = 1_790_000_000_000.0f64 + i as f64 / 1000.0;
            let lat = 6.5 + (i % 1000) as f64 / 10_000.0;
            let lng = 3.3 + (i % 1000) as f64 / 10_000.0;
            let acc = 4.0f32;
            unsafe {
                INPUT[at..at + 4].copy_from_slice(&MAGIC.to_le_bytes());
                INPUT[at + 4] = VERSION;
                INPUT[at + 5] = kind;
                INPUT[at + 6] = priority;
                INPUT[at + 7] = (i % 2) as u8;
                INPUT[at + 8..at + 12].copy_from_slice(&seq.to_le_bytes());
                INPUT[at + 12..at + 20].copy_from_slice(&ts.to_le_bytes());
                INPUT[at + 20..at + 28].copy_from_slice(&lat.to_le_bytes());
                INPUT[at + 28..at + 36].copy_from_slice(&lng.to_le_bytes());
                INPUT[at + 36..at + 40].copy_from_slice(&acc.to_le_bytes());
            }
        }
        let parsed = parse_batch(len, count);
        assert_eq!(parsed, count as i32);
        let out = unsafe { &OUTPUT[0..OUTPUT_LEN] };
        let last = (count - 1) * 8;
        assert_eq!(out[last] as u32, (count - 1) as u32);
        assert_eq!(out[last + 1], 1_790_000_000_000.0f64 + (count - 1) as f64 / 1000.0);
        assert_eq!(out[last + 5] as u8, ((count - 1) % 5 + 1) as u8);
        assert_eq!(parse_batch(len, count + 1), -1);
        assert_eq!(parse_batch(len - 1, count), -1);
    }

    #[test]
    fn version_mismatch_reports_expected_and_got() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut frame = vec![0u8; FRAME_BYTES];
        frame[0..4].copy_from_slice(&MAGIC.to_le_bytes());
        frame[4] = 9;
        frame[5] = 1;
        frame[6] = 1;
        let status = parse_single_frame(&frame);
        assert_eq!(status, -3);
        assert_eq!(last_schema_version(), 9);
        assert_eq!(FRAME_BYTES, 40);
    }

    #[test]
    fn generated_surge_frame_bytes_round_trip_hex() {
        // Ensures the hex fixture helper and byte-order conventions stay honest.
        let bytes = [0x00u8, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
        assert_eq!(hex_u64(&bytes), "0061736d01000000");
        assert_eq!(hex_decode("00ff"), vec![0x00, 0xff]);
    }
}
