//! Published NPU peak TOPS, per processor model, copied from each vendor's own specification pages
//! on 2026-10-25. A figure is shown only for an exact processor match and only next to an NPU that
//! Windows actually reports; it is the vendor's theoretical peak, never a measurement. Processors
//! whose vendor page gives no NPU figure (for example AMD's Ryzen 9 7940HS and Ryzen 7 8700G) are
//! deliberately absent.

use serde::Serialize;

pub const CHECKED: &str = "2026-10-25";

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PublishedPeak {
    pub tops: f64,
    /// The precision the vendor quotes the figure at.
    pub precision: String,
    /// The processor the figure belongs to, as the vendor names it.
    pub processor: String,
    pub source: String,
    pub checked: String,
}

/// Intel Core Ultra (Series 1, 2 and 3) and Intel Core (Series 3): processor number, tier, NPU Peak
/// TOPS (Int8) and the ARK product id the figure was read from.
const INTEL_ULTRA: &[(&str, &str, f64, u32)] = &[
    // Series 1 (Meteor Lake)
    ("125H", "5", 11.0, 236848),
    ("135H", "5", 11.0, 236850),
    ("155H", "7", 11.0, 236847),
    ("165H", "7", 11.0, 236851),
    ("185H", "9", 11.0, 236849),
    ("125U", "5", 11.0, 237330),
    ("134U", "5", 11.0, 237507),
    ("135U", "5", 11.0, 237328),
    ("155U", "7", 11.0, 237327),
    ("164U", "7", 11.0, 237508),
    ("165U", "7", 11.0, 237329),
    // Series 2 (Arrow Lake H, U, HX and S; Lunar Lake V)
    ("225H", "5", 13.0, 241749),
    ("235H", "5", 13.0, 241748),
    ("255H", "7", 13.0, 241751),
    ("265H", "7", 13.0, 241750),
    ("285H", "9", 13.0, 241747),
    ("225U", "5", 12.0, 241861),
    ("235U", "5", 12.0, 241862),
    ("235UA", "5", 12.0, 243859),
    ("255U", "7", 12.0, 241860),
    ("265U", "7", 12.0, 241859),
    ("226V", "5", 40.0, 240960),
    ("228V", "5", 40.0, 240955),
    ("236V", "5", 40.0, 240959),
    ("238V", "5", 40.0, 240951),
    ("256V", "7", 47.0, 240954),
    ("258V", "7", 47.0, 240957),
    ("266V", "7", 48.0, 240956),
    ("268V", "7", 48.0, 240958),
    ("288V", "9", 48.0, 240961),
    ("235HX", "5", 13.0, 242296),
    ("245HX", "5", 13.0, 242295),
    ("251HX", "7", 13.0, 245959),
    ("255HX", "7", 13.0, 242292),
    ("265HX", "7", 13.0, 242294),
    ("275HX", "7", 13.0, 242293),
    ("285HX", "9", 13.0, 242297),
    ("270HX PLUS", "7", 13.0, 245961),
    ("290HX PLUS", "9", 13.0, 245960),
    ("225", "5", 13.0, 241070),
    ("225F", "5", 13.0, 241069),
    ("225T", "5", 13.0, 241870),
    ("235", "5", 13.0, 241674),
    ("235T", "5", 13.0, 241872),
    ("235A", "5", 13.0, 243758),
    ("235TA", "5", 13.0, 243757),
    ("245", "5", 13.0, 241876),
    ("245T", "5", 13.0, 241874),
    ("245K", "5", 13.0, 241067),
    ("245KF", "5", 13.0, 241066),
    ("250K PLUS", "5", 13.0, 245694),
    ("250KF PLUS", "5", 13.0, 245689),
    ("265", "7", 13.0, 241068),
    ("265F", "7", 13.0, 241064),
    ("265T", "7", 13.0, 241065),
    ("265K", "7", 13.0, 241063),
    ("265KF", "7", 13.0, 241062),
    ("270K PLUS", "7", 13.0, 245692),
    ("285", "9", 13.0, 241061),
    ("285T", "9", 13.0, 241059),
    ("285K", "9", 13.0, 241060),
    // Series 3 (Panther Lake)
    ("322", "5", 46.0, 245716),
    ("332", "5", 46.0, 245718),
    ("325", "5", 47.0, 245720),
    ("335", "5", 47.0, 245727),
    ("336H", "5", 47.0, 245533),
    ("338H", "5", 47.0, 245531),
    ("355", "7", 49.0, 245722),
    ("365", "7", 49.0, 245713),
    ("356H", "7", 50.0, 245532),
    ("366H", "7", 50.0, 245530),
    ("386H", "9", 50.0, 245529),
    ("358H", "X7", 50.0, 245527),
    ("368H", "X7", 50.0, 245523),
    ("378H", "X9", 50.0, 246128),
    ("388H", "X9", 50.0, 245526),
];

/// Intel Core (Series 3), without "Ultra".
const INTEL_CORE: &[(&str, &str, f64, u32)] = &[
    ("304", "3", 15.0, 246020),
    ("305", "3", 15.0, 246019),
    ("315", "5", 15.0, 246127),
    ("320", "5", 16.0, 246018),
    ("330", "5", 16.0, 246016),
    ("350", "7", 17.0, 246017),
    ("360", "7", 17.0, 246015),
];

/// AMD: product name as AMD writes it (without "AMD"), "NPU TOPS" from the product page, and the
/// page's path under amd.com/en/products/processors/.
const AMD: &[(&str, f64, &str)] = &[
    ("Ryzen AI 9 HX 375", 55.0, "laptop/ryzen/ai-300-series/amd-ryzen-ai-9-hx-375.html"),
    ("Ryzen AI 9 HX 370", 50.0, "laptop/ryzen/ai-300-series/amd-ryzen-ai-9-hx-370.html"),
    ("Ryzen AI 9 365", 50.0, "laptop/ryzen/ai-300-series/amd-ryzen-ai-9-365.html"),
    ("Ryzen AI 7 350", 50.0, "laptop/ryzen/ai-300-series/amd-ryzen-ai-7-350.html"),
    ("Ryzen AI 5 340", 50.0, "laptop/ryzen/ai-300-series/amd-ryzen-ai-5-340.html"),
    ("Ryzen AI 5 330", 50.0, "laptop/ryzen/ai-300-series/amd-ryzen-ai-5-330.html"),
    ("Ryzen AI Max+ 395", 50.0, "laptop/ryzen/ai-300-series/amd-ryzen-ai-max-plus-395.html"),
    ("Ryzen AI Max+ 392", 50.0, "laptop/ryzen/ai-300-series/amd-ryzen-ai-max-plus-392.html"),
    ("Ryzen AI Max+ 388", 50.0, "laptop/ryzen/ai-300-series/amd-ryzen-ai-max-plus-388.html"),
    ("Ryzen AI Max 390", 50.0, "laptop/ryzen/ai-300-series/amd-ryzen-ai-max-390.html"),
    ("Ryzen AI Max 385", 50.0, "laptop/ryzen/ai-300-series/amd-ryzen-ai-max-385.html"),
    ("Ryzen AI 9 HX 475", 60.0, "laptop/ryzen/ai-400-series/amd-ryzen-ai-9-hx-475.html"),
    ("Ryzen AI 9 HX 470", 55.0, "laptop/ryzen/ai-400-series/amd-ryzen-ai-9-hx-470.html"),
    ("Ryzen AI 9 465", 50.0, "laptop/ryzen/ai-400-series/amd-ryzen-ai-9-465.html"),
    ("Ryzen AI 7 450", 50.0, "laptop/ryzen/ai-400-series/amd-ryzen-ai-7-450.html"),
    ("Ryzen AI 7 445", 50.0, "laptop/ryzen/ai-400-series/amd-ryzen-ai-7-445.html"),
    ("Ryzen AI 5 435", 50.0, "laptop/ryzen/ai-400-series/amd-ryzen-ai-5-435.html"),
    ("Ryzen AI 5 430", 50.0, "laptop/ryzen/ai-400-series/amd-ryzen-ai-5-430.html"),
    ("Ryzen 9 270", 16.0, "laptop/ryzen/200-series/amd-ryzen-9-270.html"),
    ("Ryzen 7 260", 16.0, "laptop/ryzen/200-series/amd-ryzen-7-260.html"),
    ("Ryzen 7 250", 16.0, "laptop/ryzen/200-series/amd-ryzen-7-250.html"),
    ("Ryzen 5 240", 16.0, "laptop/ryzen/200-series/amd-ryzen-5-240.html"),
    ("Ryzen 5 230", 16.0, "laptop/ryzen/200-series/amd-ryzen-5-230.html"),
    ("Ryzen 9 8945HS", 16.0, "laptop/ryzen/8000-series/amd-ryzen-9-8945hs.html"),
    ("Ryzen 7 8845HS", 16.0, "laptop/ryzen/8000-series/amd-ryzen-7-8845hs.html"),
    ("Ryzen 7 8840HS", 16.0, "laptop/ryzen/8000-series/amd-ryzen-7-8840hs.html"),
    ("Ryzen 5 8645HS", 16.0, "laptop/ryzen/8000-series/amd-ryzen-5-8645hs.html"),
    ("Ryzen 5 8640HS", 16.0, "laptop/ryzen/8000-series/amd-ryzen-5-8640hs.html"),
    ("Ryzen 7 8840U", 16.0, "laptop/ryzen/8000-series/amd-ryzen-7-8840u.html"),
    ("Ryzen 5 8640U", 16.0, "laptop/ryzen/8000-series/amd-ryzen-5-8640u.html"),
    ("Ryzen 7 7840U", 10.0, "laptop/ryzen/7000-series/amd-ryzen-7-7840u.html"),
    ("Ryzen 5 7640U", 10.0, "laptop/ryzen/7000-series/amd-ryzen-5-7640u.html"),
];

/// Qualcomm: part number and the "Tera Operations Per Second" of its Hexagon NPU, from the
/// comparison table on the Snapdragon laptop product pages.
const QUALCOMM: &[(&str, &str, f64)] = &[
    ("X1E-00-1DE", "Snapdragon X Elite", 45.0),
    ("X1E-84-100", "Snapdragon X Elite", 45.0),
    ("X1E-80-100", "Snapdragon X Elite", 45.0),
    ("X1E-78-100", "Snapdragon X Elite", 45.0),
    ("X1P-66-100", "Snapdragon X Plus", 45.0),
    ("X1P-64-100", "Snapdragon X Plus", 45.0),
    ("X1P-46-100", "Snapdragon X Plus", 45.0),
    ("X1P-42-100", "Snapdragon X Plus", 45.0),
    ("X1-26-100", "Snapdragon X", 45.0),
    ("X1-26-101", "Snapdragon X", 45.0),
    ("X2P-64-100", "Snapdragon X2 Plus", 80.0),
    ("X2P-42-100", "Snapdragon X2 Plus", 80.0),
    ("X2E-96-100", "Snapdragon X2 Elite", 80.0),
    ("X2E-94-100", "Snapdragon X2 Elite", 80.0),
    ("X2E-90-100", "Snapdragon X2 Elite", 85.0),
    ("X2E-88-100", "Snapdragon X2 Elite", 80.0),
    ("X2E-84-100", "Snapdragon X2 Elite", 85.0),
    ("X2E-80-100", "Snapdragon X2 Elite", 80.0),
    ("X2E-78-100", "Snapdragon X2 Elite", 80.0),
];

/// Upper case, trademark marks and dashes removed, single spaces: "Intel(R) Core(TM) Ultra 5 225H"
/// becomes "INTEL CORE ULTRA 5 225H".
pub fn normalize(brand: &str) -> String {
    let s = brand.to_uppercase().replace("(R)", " ").replace("(TM)", " ").replace(['®', '™', ','], " ");
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Whether `needle` occurs in `hay` as whole space-separated words.
fn has_words(hay: &str, needle: &str) -> bool {
    let (h, n) = (format!(" {hay} "), format!(" {needle} "));
    h.contains(&n)
}

/// The vendor's published NPU peak for this exact processor, or None. `cpu_vendor` is the CPUID
/// vendor string ("GenuineIntel", "AuthenticAMD") or empty; `npu_vendor` is the NPU's PCI or ACPI
/// vendor. The figure is only returned when the NPU belongs to the processor's own vendor, since a
/// processor's NPU figure says nothing about a separate accelerator card.
pub fn published_peak(brand: &str, npu_vendor: &str) -> Option<PublishedPeak> {
    let b = normalize(brand);
    let peak = |tops: f64, processor: String, source: String| PublishedPeak { tops, precision: "INT8".into(), processor, source, checked: CHECKED.into() };
    if npu_vendor == "Intel" && b.contains("INTEL") {
        for (num, tier, tops, id) in INTEL_ULTRA {
            if has_words(&b, &format!("ULTRA {tier} {num}")) {
                return Some(peak(*tops, format!("Intel Core Ultra {tier} {}", title_suffix(num)), intel_source(*id)));
            }
        }
        for (num, tier, tops, id) in INTEL_CORE {
            if has_words(&b, &format!("CORE {tier} {num}")) {
                return Some(peak(*tops, format!("Intel Core {tier} {num}"), intel_source(*id)));
            }
        }
        return None;
    }
    if npu_vendor == "AMD" && b.contains("AMD") {
        // Longest names first, so "Ryzen AI 9 HX 375" is not taken for a shorter name it contains.
        let mut rows: Vec<_> = AMD.iter().collect();
        rows.sort_by_key(|r| std::cmp::Reverse(r.0.len()));
        for (name, tops, path) in rows {
            if has_words(&b, &normalize(name)) {
                return Some(peak(*tops, format!("AMD {name}"), format!("https://www.amd.com/en/products/processors/{path}")));
            }
        }
        return None;
    }
    if npu_vendor == "Qualcomm" && (b.contains("SNAPDRAGON") || b.contains("QUALCOMM")) {
        let compact: String = b.chars().filter(|c| *c != '-').collect();
        for (part, family, tops) in QUALCOMM {
            let p: String = part.chars().filter(|c| *c != '-').collect();
            if compact.split(' ').any(|w| w == p) {
                return Some(peak(*tops, format!("{family} {part}"), qualcomm_source(family)));
            }
        }
    }
    None
}

/// "270HX PLUS" -> "270HX Plus", as Intel writes it.
fn title_suffix(num: &str) -> String {
    num.replace(" PLUS", " Plus")
}

fn intel_source(id: u32) -> String {
    format!("https://www.intel.com/content/www/us/en/products/compare.html?productIds={id}")
}

fn qualcomm_source(family: &str) -> String {
    let slug = family.to_lowercase().replace(' ', "-");
    format!("https://www.qualcomm.com/laptops/products/{slug}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_brand_strings() {
        assert_eq!(normalize("Intel(R) Core(TM) Ultra 5 225H"), "INTEL CORE ULTRA 5 225H");
        assert_eq!(normalize("AMD Ryzen™ AI 9 HX 370 w/ Radeon 890M"), "AMD RYZEN AI 9 HX 370 W/ RADEON 890M");
    }

    #[test]
    fn intel_exact_match_only() {
        let p = published_peak("Intel(R) Core(TM) Ultra 5 225H", "Intel").unwrap();
        assert_eq!((p.tops, p.processor.as_str()), (13.0, "Intel Core Ultra 5 225H"));
        assert!(p.source.ends_with("productIds=241749"));
        // 225H must not match 225HX-style names, and the desktop 225 must not match 225H.
        assert_eq!(published_peak("Intel(R) Core(TM) Ultra 5 225", "Intel").unwrap().source, intel_source(241070));
        assert_eq!(published_peak("Intel(R) Core(TM) Ultra 7 258V", "Intel").unwrap().tops, 47.0);
        assert_eq!(published_peak("Intel(R) Core(TM) Ultra 7 270K Plus", "Intel").unwrap().processor, "Intel Core Ultra 7 270K Plus");
        assert_eq!(published_peak("Intel(R) Core(TM) Ultra X9 388H", "Intel").unwrap().tops, 50.0);
        assert_eq!(published_peak("Intel(R) Core(TM) 5 320", "Intel").unwrap().tops, 16.0);
        // Older Core processors have no NPU figure, even when the number looks similar.
        assert_eq!(published_peak("Intel(R) Core(TM) 5 120U", "Intel"), None);
        assert_eq!(published_peak("12th Gen Intel(R) Core(TM) i5-1235U", "Intel"), None);
        // The tier must agree with the number.
        assert_eq!(published_peak("Intel(R) Core(TM) Ultra 9 225H", "Intel"), None);
    }

    #[test]
    fn amd_longest_name_wins() {
        assert_eq!(published_peak("AMD Ryzen AI 9 HX 375 w/ Radeon 890M", "AMD").unwrap().tops, 55.0);
        assert_eq!(published_peak("AMD Ryzen AI 9 HX 370 w/ Radeon 890M", "AMD").unwrap().tops, 50.0);
        assert_eq!(published_peak("AMD Ryzen AI Max+ 395 w/ Radeon 8060S", "AMD").unwrap().processor, "AMD Ryzen AI Max+ 395");
        assert_eq!(published_peak("AMD Ryzen 7 8845HS w/ Radeon 780M Graphics", "AMD").unwrap().tops, 16.0);
        // AMD's page for the 7940HS gives no NPU figure, so none is shown.
        assert_eq!(published_peak("AMD Ryzen 9 7940HS w/ Radeon 780M Graphics", "AMD"), None);
        // A PRO part is a different product.
        assert_eq!(published_peak("AMD Ryzen AI 9 HX PRO 370", "AMD"), None);
    }

    #[test]
    fn qualcomm_part_numbers() {
        let p = published_peak("Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Oryon(TM) CPU", "Qualcomm").unwrap();
        assert_eq!((p.tops, p.processor.as_str()), (45.0, "Snapdragon X Elite X1E-78-100"));
        assert!(p.source.ends_with("/snapdragon-x-elite"));
        assert_eq!(published_peak("Snapdragon(R) X2 Elite - X2E-90-100", "Qualcomm").unwrap().tops, 85.0);
    }

    #[test]
    fn vendor_must_match_the_processor() {
        // An Intel figure is not attached to some other vendor's accelerator in an Intel PC.
        assert_eq!(published_peak("Intel(R) Core(TM) Ultra 5 225H", "AMD"), None);
        assert_eq!(published_peak("AMD Ryzen AI 9 HX 370", "Intel"), None);
    }
}
