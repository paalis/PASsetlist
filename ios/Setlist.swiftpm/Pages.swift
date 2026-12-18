import UIKit
import PDFKit

// Felles for scenemodus og notehefte: hvilke sider en fil har, hvordan de tegnes,
// og hvordan Pencil-streker tegnes (samme formler som nettsiden, notes/viewer.js).

/// Én side i notevisningen.
struct NotePage: Identifiable {
    let id: String
    let itemID: String
    let song: Int
    let title: String
    let next: String?
    let file: FileRef
    let index: Int
    let source: PageSource
}

/// Innholdet i en fil, klart til å tegnes.
enum PageSource {
    case pdf(PDFDocument)
    case image(UIImage)
    case text(String, [TextLayout.Page])

    init?(url: URL, ref: FileRef) {
        switch ref.kind {
        case .pdf:
            guard let doc = PDFDocument(url: url) else { return nil }
            self = .pdf(doc)
        case .image:
            guard let img = UIImage(contentsOfFile: url.path) else { return nil }
            self = .image(img)
        case .text:
            let text = (try? String(contentsOf: url, encoding: .utf8)) ?? (try? String(contentsOf: url, encoding: .isoLatin1)) ?? ""
            self = .text(text, TextLayout.pages(text))
        case .unknown:
            return nil
        }
    }

    var pageCount: Int {
        switch self {
        case .pdf(let doc): return doc.pageCount
        case .image: return 1
        case .text(_, let pages): return pages.count
        }
    }

    /// Bredde/høyde for siden (PDF: synlig område med rotasjon, som pdf.js).
    func aspect(_ index: Int) -> CGFloat {
        switch self {
        case .pdf(let doc):
            guard let page = doc.page(at: index) else { return 1 / sqrt(2) }
            var size = page.bounds(for: .cropBox).size
            if page.rotation % 180 != 0 { size = CGSize(width: size.height, height: size.width) }
            return size.height > 0 ? size.width / size.height : 1
        case .image(let img):
            return img.size.height > 0 ? img.size.width / img.size.height : 1
        case .text:
            return TextLayout.a4.width / TextLayout.a4.height
        }
    }

    /// Tegner siden som bilde i gitt bredde (piksler).
    func render(_ index: Int, width: CGFloat, song: Int, title: String) -> UIImage {
        let size = CGSize(width: width, height: width / aspect(index))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: size, format: format).image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(origin: .zero, size: size))
            switch self {
            case .pdf(let doc):
                if let page = doc.page(at: index) {
                    page.thumbnail(of: size, for: .cropBox).draw(in: CGRect(origin: .zero, size: size))
                }
            case .image(let img):
                img.draw(in: CGRect(origin: .zero, size: size))
            case .text(_, let pages):
                let k = size.width / TextLayout.a4.width
                ctx.cgContext.scaleBy(x: k, y: k)
                Self.drawTextPage(pages[index], song: song, title: title)
            }
        }
    }

    /// Tekstside i A4-punkter, samme plassering som nettsiden og noteheftet.
    static func drawTextPage(_ page: TextLayout.Page, song: Int, title: String) {
        let h = TextLayout.a4.height
        if page.title {
            let attrs: [NSAttributedString.Key: Any] = [.font: UIFont.boldSystemFont(ofSize: 16), .foregroundColor: UIColor.black]
            ("\(song). \(title)" as NSString).draw(at: CGPoint(x: 50, y: h - (h - 60) - 16 * 0.93), withAttributes: attrs)
        }
        let mono = UIFont(name: "Courier", size: 10.5) ?? .monospacedSystemFont(ofSize: 10.5, weight: .regular)
        let attrs: [NSAttributedString.Key: Any] = [.font: mono, .foregroundColor: UIColor(white: 0.07, alpha: 1)]
        for row in page.rows {
            // y er grunnlinjen fra bunnen (PDF); draw(at:) bruker øvre kant
            (String(row.text.prefix(90)) as NSString).draw(at: CGPoint(x: 50, y: h - row.y - mono.ascender), withAttributes: attrs)
        }
    }
}

enum Ink {
    static let penWidth = 0.0032
    static let markerWidth = 0.022
    static let markerColor = "#ffd400"
    /// Strekstørrelser (andel av sidebredden) – samme som nettsiden. Middels (1) er standard.
    static let penSizes: [(name: String, w: Double)] = [("Tynn", 0.0018), ("Middels", 0.0032), ("Tykk", 0.0058)]
    static let markerSizes: [(name: String, w: Double)] = [("Smal", 0.012), ("Middels", 0.022), ("Bred", 0.036)]
    static let colors: [(name: String, hex: String)] = [("Rød", "#e5243b"), ("Blå", "#1f6feb"), ("Svart", "#111111")]

    /// Fjerner punkter som ligger tettere enn `minDist` (sidepunkter) fra forrige beholdte punkt –
    /// pennen gir opptil 240 punkter i sekundet, langt flere enn som synes. Første og siste
    /// punkt beholdes alltid, og punkter der trykket endrer seg merkbart. Samme som nettsiden.
    static func thin(_ p: [Double], width: Double, height: Double, minDist: Double) -> [Double] {
        guard p.count > 6 else { return p }
        var out = Array(p[0..<3])
        var i = 3
        while i < p.count - 3 {
            let j = out.count - 3
            let dx = (p[i] - out[j]) * width
            let dy = (p[i + 1] - out[j + 1]) * height
            if (dx * dx + dy * dy).squareRoot() >= minDist || abs(p[i + 2] - out[j + 2]) >= 0.08 {
                out.append(contentsOf: p[i..<(i + 3)])
            }
            i += 3
        }
        out.append(contentsOf: p[(p.count - 3)...])
        return out
    }

    /// Omtrentlig størrelse i Firestore. Maks 1 MiB per side (ett dokument) og 3000 streker.
    static func noteBytes(_ strokes: [Stroke]) -> Int { strokes.reduce(0) { $0 + 80 + $1.p.count * 8 } }
    static let noteWarn = 800_000
    static let noteThin = 900_000
    static let noteMax = 1_000_000
    static let maxStrokes = 3000

    static func uiColor(_ css: String) -> UIColor {
        let v = UInt32(css.trimmingCharacters(in: CharacterSet(charactersIn: "#")), radix: 16) ?? 0x111111
        return UIColor(red: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255, blue: CGFloat(v & 0xFF) / 255, alpha: 1)
    }

    /// Tegner streker i et rektangel (koordinatene er normalisert 0–1).
    static func draw(_ strokes: [Stroke], in rect: CGRect, context ctx: CGContext) {
        for st in strokes { draw(st, in: rect, context: ctx) }
    }

    static func draw(_ st: Stroke, in rect: CGRect, context ctx: CGContext) {
        let p = st.p
        guard p.count >= 3 else { return }
        let W = Double(rect.width), H = Double(rect.height)
        let ox = Double(rect.minX), oy = Double(rect.minY)
        let n = p.count / 3
        func pt(_ k: Int) -> CGPoint { CGPoint(x: ox + p[k * 3] * W, y: oy + p[k * 3 + 1] * H) }
        func mid(_ a: CGPoint, _ b: CGPoint) -> CGPoint { CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2) }
        ctx.saveGState()
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)
        if st.t == "marker" {
            ctx.setBlendMode(.multiply)
            ctx.setAlpha(0.38)
            ctx.setStrokeColor(uiColor(st.c.isEmpty ? markerColor : st.c).cgColor)
            ctx.setLineWidth(CGFloat(st.w * W))
            ctx.beginPath()
            ctx.move(to: pt(0))
            if n == 1 {
                ctx.addLine(to: CGPoint(x: pt(0).x + 0.01, y: pt(0).y))
            } else if n == 2 {
                ctx.addLine(to: pt(1))
            } else {
                // Myk kurve gjennom midtpunktene
                for k in 1..<(n - 1) {
                    ctx.addQuadCurve(to: k == n - 2 ? pt(n - 1) : mid(pt(k), pt(k + 1)), control: pt(k))
                }
            }
            ctx.strokePath()
        } else {
            let color = uiColor(st.c).cgColor
            ctx.setStrokeColor(color)
            ctx.setFillColor(color)
            func width(_ pressure: Double) -> CGFloat { CGFloat(st.w * W * (0.4 + 0.8 * pressure)) }
            if n == 1 {
                let r = width(p[2]) / 2
                ctx.fillEllipse(in: CGRect(x: pt(0).x - r, y: pt(0).y - r, width: r * 2, height: r * 2))
            } else if n == 2 {
                ctx.setLineWidth(width((p[2] + p[5]) / 2))
                ctx.beginPath()
                ctx.move(to: pt(0))
                ctx.addLine(to: pt(1))
                ctx.strokePath()
            } else {
                // Myke kurvebiter gjennom midtpunktene; hver bit får bredde etter trykket
                for k in 1..<(n - 1) {
                    let start = k == 1 ? pt(0) : mid(pt(k - 1), pt(k))
                    let end = k == n - 2 ? pt(n - 1) : mid(pt(k), pt(k + 1))
                    ctx.setLineWidth(width(p[k * 3 + 2]))
                    ctx.beginPath()
                    ctx.move(to: start)
                    ctx.addQuadCurve(to: end, control: pt(k))
                    ctx.strokePath()
                }
            }
        }
        ctx.restoreGState()
    }

    /// Området (i punkter) som punktene fra og med `from` dekker, med plass til strekbredden.
    static func bounds(_ st: Stroke, from: Int = 0, in rect: CGRect) -> CGRect {
        let p = st.p
        guard p.count >= 3 else { return .null }
        let W = Double(rect.width), H = Double(rect.height)
        var minX = Double.infinity, minY = Double.infinity, maxX = -Double.infinity, maxY = -Double.infinity
        var i = max(0, from) * 3
        while i + 1 < p.count {
            let x = p[i] * W, y = p[i + 1] * H
            minX = min(minX, x); maxX = max(maxX, x); minY = min(minY, y); maxY = max(maxY, y)
            i += 3
        }
        guard minX.isFinite else { return .null }
        let pad = st.w * W * 1.3 + 4
        let x0: Double = Double(rect.minX) + minX - pad
        let y0: Double = Double(rect.minY) + minY - pad
        return CGRect(x: x0, y: y0, width: maxX - minX + pad * 2, height: maxY - minY + pad * 2)
    }
}

/// Tegner notesider i bakgrunnen (ikke på hovedtråden, så berøring og Pencil aldri venter)
/// og holder de siste ferdigtegnede sidene klare – gjeldende side og naboene – så det går
/// fort å bla. Én side tegnes om gangen; samme side bestilt to ganger tegnes bare én gang.
final class PageRenderCache: @unchecked Sendable {
    private let queue = DispatchQueue(label: "setlistlive.page-render", qos: .userInitiated)
    private let lock = NSLock()
    private var images: [String: UIImage] = [:]
    private var order: [String] = [] // eldst først
    private var waiting: [String: [(UIImage) -> Void]] = [:]
    private let limit = 4 // ca. 15 MB per side på iPad – holder minnebruken nede

    static func key(_ pg: NotePage, _ pixels: CGFloat) -> String { "\(pg.id)@\(Int(pixels.rounded()))" }

    /// Ferdigtegnet side, hvis den finnes (straks, uten å vente).
    func cached(_ pg: NotePage, pixels: CGFloat) -> UIImage? {
        lock.lock()
        defer { lock.unlock() }
        return images[Self.key(pg, pixels)]
    }

    /// Tegner siden (eller henter den ferdige). `keep: false` for skarpe zoom-bilder,
    /// som ikke skal skyve nabosidene ut av hurtiglageret.
    func image(_ pg: NotePage, pixels: CGFloat, keep: Bool = true) async -> UIImage {
        await withCheckedContinuation { cont in
            request(pg, pixels: pixels, keep: keep) { cont.resume(returning: $0) }
        }
    }

    /// Tegner siden i bakgrunnen, klar til man blar dit.
    func prefetch(_ pg: NotePage, pixels: CGFloat) {
        request(pg, pixels: pixels, keep: true, done: nil)
    }

    func clear() {
        lock.lock()
        images = [:]
        order = []
        lock.unlock()
    }

    private func request(_ pg: NotePage, pixels: CGFloat, keep: Bool, done: ((UIImage) -> Void)?) {
        let key = Self.key(pg, pixels)
        lock.lock()
        if let img = images[key] {
            order.removeAll { $0 == key }
            order.append(key)
            lock.unlock()
            done?(img)
            return
        }
        if waiting[key] != nil { // tegnes allerede
            if let done { waiting[key]?.append(done) }
            lock.unlock()
            return
        }
        waiting[key] = done.map { [$0] } ?? []
        lock.unlock()

        let source = pg.source, index = pg.index, song = pg.song, title = pg.title
        queue.async { [self] in
            let img = autoreleasepool { source.render(index, width: pixels, song: song, title: title) }
            lock.lock()
            if keep {
                images[key] = img
                order.removeAll { $0 == key }
                order.append(key)
                while order.count > limit { images[order.removeFirst()] = nil }
            }
            let callbacks = waiting.removeValue(forKey: key) ?? []
            lock.unlock()
            for cb in callbacks { cb(img) }
        }
    }
}
