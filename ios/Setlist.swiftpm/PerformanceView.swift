import SwiftUI
import UIKit

/// Scenemodus: alle noter i setlistens rekkefølge i fullskjerm, med Pencil-notater
/// som deles med bandet (samme format som nettsiden).
///  - Apple Pencil tegner alltid – også når siden er zoomet. Håndflaten kan hvile på skjermen.
///  - Fingeren blar (sveip eller trykk i venstre/høyre kant).
///  - To fingre zoomer, én finger flytter siden når den er zoomet, dobbelttrykk zoomer inn/ut.
///  - Dobbelttrykk på Apple Pencil bytter mellom viskelær og penn.
///  - «Tegn med finger» lar fingeren (og musen i simulatoren) tegne; da flyttes siden med to fingre.
///  - Bluetooth-pedal/tastatur: → ↓ PgDn mellomrom Enter = neste, ← ↑ PgUp Backspace = forrige, Esc = lukk.
@MainActor
struct PerformanceView: View {
    let setlist: Setlist
    var startItemID: String? = nil
    @EnvironmentObject private var store: Store
    @Environment(\.dismiss) private var dismiss

    @State private var pages: [NotePage] = []
    @State private var loadingText = "Henter noter …"
    @State private var loadingMore = false // flere filer lastes fortsatt (sidelisten vokser)
    @State private var current = 0
    @State private var strokes: [Stroke] = []
    @State private var loaded = false
    @State private var undo: [[Stroke]] = []
    @State private var tool = "pen"
    @State private var color = Ink.colors[0].hex
    @State private var fingerDraws = false
    @State private var drawingNow = false
    @State private var saveTask: Task<Void, Never>?
    @State private var pageImage: UIImage?
    @State private var renderer = PageRenderCache()
    @State private var area: CGSize = .zero // plassen siden får på skjermen
    @State private var hint: String?
    @State private var showingSongs = false
    @State private var backTo: Int?
    @State private var pencilSeen = false
    @State private var zoom: CGFloat = 1
    @State private var toolBeforeEraser = "pen"
    @AppStorage("inkPenSize") private var penSize = 1
    @AppStorage("inkMarkerSize") private var markerSize = 1
    @AppStorage("performanceToolsOpen") private var toolsOpen = false

    var body: some View {
        // Ingen fast topplinje: siden får hele høyden, og to små faner henger ned fra toppen
        // (låtvelgeren til venstre, ✎ penn og verktøy til høyre).
        ZStack(alignment: .top) {
            GeometryReader { geo in
                ZStack {
                    Color(hex: 0x050407)
                    if pages.indices.contains(current) {
                        let pg = pages[current]
                        let a = pg.source.aspect(pg.index)
                        let w = min(geo.size.width - 16, (geo.size.height - 16) * a)
                        let size = CGSize(width: w, height: w / a)
                        NotePageCanvas(
                            pageID: pg.id, pageSize: size, image: pageImage, strokes: strokes,
                            ink: InkConfig(tool: tool, color: color, fingerDraws: fingerDraws, enabled: loaded,
                                           penWidth: Ink.penSizes[min(2, max(0, penSize))].w,
                                           markerWidth: Ink.markerSizes[min(2, max(0, markerSize))].w,
                                           onStroke: commit, onErase: erase, onBegin: beginEdit, onDrawingChange: { drawingNow = $0 },
                                           onSwipe: { go($0) }, onTap: { x in if x < 0.3 { go(-1) } else if x > 0.7 { go(1) } else { toolHint() } },
                                           onPencil: { pencilSeen = true }, onPencilDoubleTap: togglePencilEraser),
                            onZoom: { zoom = $0 },
                            onKey: handleKey)
                        .frame(width: geo.size.width, height: geo.size.height)
                        // Ny oppløsning når siden zoomes (trinnvis, så det ikke tegnes for ofte)
                        .task(id: "\(pg.id)-\(Int(w))-\(zoomStep)") { await renderPage(pg, area: geo.size, step: zoomStep) }
                    } else {
                        Text(loadingText).foregroundStyle(Theme.muted)
                    }
                    HStack {
                        navButton("chevron.left", disabled: current == 0) { go(-1) }
                        Spacer()
                        navButton("chevron.right", disabled: current >= pages.count - 1) { go(1) }
                    }
                    .padding(.horizontal, 10)
                }
            }
            header
        }
        .overlay(alignment: .topLeading) {
            if showingSongs {
                ZStack(alignment: .topLeading) {
                    Color.black.opacity(0.001).ignoresSafeArea() // trykk utenfor lukker
                        .onTapGesture { withAnimation { showingSongs = false } }
                    songList.padding(.top, 54).padding(.leading, 12)
                }
                .transition(.opacity)
            }
        }
        .overlay(alignment: .bottom) {
            if let backTo, pages.indices.contains(backTo) {
                let from = pages[backTo]
                Button { jumpBack() } label: {
                    Text("↩ Tilbake til \(from.song). \(from.title)").font(.subheadline.bold()).foregroundStyle(.black)
                        .padding(.horizontal, 18).padding(.vertical, 11)
                        .background(Color(hex: 0xF6F3EF), in: Capsule())
                }
                .buttonStyle(.plain)
                .padding(.bottom, hint == nil ? 28 : 84)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .overlay(alignment: .bottom) {
            if let hint {
                Text(hint).font(.subheadline.bold()).foregroundStyle(.black)
                    .padding(.horizontal, 18).padding(.vertical, 11)
                    .background(Color(hex: 0xF6F3EF), in: Capsule())
                    .padding(.bottom, 28)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .background(Color(hex: 0x050407))
        .preferredColorScheme(.dark)
        .statusBarHidden()
        .persistentSystemOverlays(.hidden)
        .task { await buildPages() }
        .task(id: current) { await pollRemote() }
        .onAppear { UIApplication.shared.isIdleTimerDisabled = true }
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = false }
    }

    // MARK: - Toppfelt og verktøy

    private var header: some View {
        HStack(alignment: .top) {
            leftTab
            Spacer(minLength: 12)
            VStack(alignment: .trailing, spacing: 8) {
                rightTab
                if toolsOpen {
                    toolsPanel.transition(.move(edge: .top).combined(with: .opacity))
                }
            }
        }
        .padding(.horizontal, 12)
    }

    /// Fane som henger ned fra toppen av skjermen.
    private func tab<C: View>(@ViewBuilder _ content: () -> C) -> some View {
        content()
            .padding(.horizontal, 6).padding(.top, 4).padding(.bottom, 5)
            .background {
                UnevenRoundedRectangle(bottomLeadingRadius: 12, bottomTrailingRadius: 12)
                    .fill(Theme.surface.opacity(0.92))
                    .overlay(UnevenRoundedRectangle(bottomLeadingRadius: 12, bottomTrailingRadius: 12).stroke(Theme.line))
                    .shadow(color: .black.opacity(0.45), radius: 12, y: 6)
                    .ignoresSafeArea(edges: .top)
            }
    }

    /// Lukk + låtvelger (trykk på tittelen for å hoppe til en annen låt).
    private var leftTab: some View {
        tab {
            HStack(spacing: 2) {
                Button { close() } label: { Image(systemName: "xmark").font(.headline).frame(width: 36, height: 36) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Lukk")
                if pages.indices.contains(current) {
                    let pg = pages[current]
                    Button { withAnimation(.easeOut(duration: 0.15)) { showingSongs.toggle() } } label: {
                        VStack(alignment: .leading, spacing: 0) {
                            HStack(spacing: 6) {
                                Text("\(pg.song). \(pg.title)".uppercased()).font(Theme.poster(19)).lineLimit(1)
                                Image(systemName: "chevron.down").font(.system(size: 11, weight: .bold))
                                    .rotationEffect(.degrees(showingSongs ? 180 : 0))
                            }
                            Text(pg.next.map { "Neste: \($0)" } ?? "Siste låt").font(.system(size: 12)).foregroundStyle(Theme.muted).lineLimit(1)
                        }
                        .padding(.horizontal, 8).padding(.vertical, 2)
                        .background(showingSongs ? Theme.surface2 : Color.clear, in: RoundedRectangle(cornerRadius: 8))
                        .foregroundStyle(Theme.text)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Vis alle låtene og hopp til en annen")
                }
            }
        }
        .frame(maxWidth: 440, alignment: .leading)
    }

    /// Sideteller + ✎ som viser/skjuler verktøyene (valget huskes).
    private var rightTab: some View {
        tab {
            HStack(spacing: 4) {
                Text(pages.isEmpty ? "" : "\(current + 1)/\(pages.count)\(loadingMore ? " …" : "")")
                    .font(.system(size: 13, weight: .bold).monospacedDigit()).foregroundStyle(Theme.muted)
                    .padding(.leading, 6)
                Button { withAnimation(.easeOut(duration: 0.15)) { toolsOpen.toggle() } } label: {
                    Image(systemName: "pencil.tip").font(.system(size: 16, weight: .semibold))
                        .frame(width: 36, height: 36)
                        .background(toolsOpen ? Theme.accent.opacity(0.18) : Color.clear, in: RoundedRectangle(cornerRadius: 9))
                        .overlay(RoundedRectangle(cornerRadius: 9).stroke(toolsOpen ? Theme.accent : Color.clear))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(toolsOpen ? "Skjul penn og verktøy" : "Vis penn og verktøy")
            }
        }
    }

    /// Penn, markør, viskelær, størrelse og angre – felles ned fra ✎-fanen.
    private var toolsPanel: some View {
        HStack(spacing: 6) {
            Button {
                fingerDraws.toggle()
                showHint(fingerDraws ? "Tegning med finger/mus er på – bla med pilene eller piltastene." : "Fingeren blar igjen. Apple Pencil tegner alltid.")
            } label: {
                Label("Tegn", systemImage: "hand.draw")
                    .font(.system(size: 13, weight: .bold)).textCase(.uppercase)
                    .padding(.horizontal, 12).frame(height: 40)
                    .background(fingerDraws ? Theme.accent.opacity(0.18) : Theme.surface2, in: RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).stroke(fingerDraws ? Theme.accent : Theme.border))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Tegn med finger")
            penButton
            toolButton(active: tool == "marker", label: "Markør") {
                Image(systemName: "highlighter").foregroundStyle(Color(hex: 0xFFD400))
            } action: { tool = "marker"; toolHint() }
            toolButton(active: tool == "eraser", label: "Viskelær") { Image(systemName: "eraser") } action: { tool = "eraser"; toolHint() }
            sizeMenu
            toolButton(active: false, label: "Angre") { Image(systemName: "arrow.uturn.backward") } action: { undoLast() }
        }
        .padding(6)
        .background(Theme.surface.opacity(0.94), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line))
        .shadow(color: .black.opacity(0.5), radius: 14, y: 8)
    }

    /// Pennen: én knapp i valgt farge. Første trykk velger pennen; når pennen er valgt,
    /// åpner et trykk fargemenyen (fargene vises ikke hele tiden).
    @ViewBuilder private var penButton: some View {
        let name = Ink.colors.first { $0.hex == color }?.name ?? ""
        if tool != "pen" {
            toolButton(active: false, label: "Penn \(name)") { penIcon } action: { tool = "pen"; toolHint() }
        } else {
            Menu {
                Section("Pennefarge") {
                    ForEach(Ink.colors, id: \.hex) { c in
                        Button {
                            color = c.hex
                        } label: {
                            if c.hex == color { Label(c.name, systemImage: "checkmark") } else { Text(c.name) }
                        }
                    }
                }
            } label: {
                penIcon
                    .frame(width: 40, height: 40)
                    .background(Theme.accent.opacity(0.18), in: RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.accent))
            }
            .accessibilityLabel("Penn \(name) – velg farge")
        }
    }

    private var penIcon: some View {
        HStack(spacing: 3) {
            Circle().fill(Color(css: color)).frame(width: 16, height: 16).overlay(Circle().stroke(.white.opacity(0.85), lineWidth: 2))
            Image(systemName: "chevron.down").font(.system(size: 8, weight: .bold)).foregroundStyle(Theme.muted)
        }
    }

    /// Velg strekstørrelse for pennen eller markøren (viskelæret bruker pennens).
    private var sizeMenu: some View {
        let marker = tool == "marker"
        let sizes = marker ? Ink.markerSizes : Ink.penSizes
        let index = min(2, max(0, marker ? markerSize : penSize))
        return Menu {
            Section(marker ? "Markør" : "Penn") {
                ForEach(sizes.indices, id: \.self) { i in
                    Button {
                        if marker { markerSize = i } else { penSize = i }
                        if tool == "eraser" { tool = "pen" }
                    } label: {
                        if i == index { Label(sizes[i].name, systemImage: "checkmark") } else { Text(sizes[i].name) }
                    }
                }
            }
        } label: {
            sizeDot(marker: marker, index: index)
                .frame(width: 40, height: 40)
                .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.border))
        }
        .accessibilityLabel("Strekstørrelse: \(sizes[index].name)")
    }

    private func sizeDot(marker: Bool, index: Int) -> some View {
        let dots: [CGFloat] = marker ? [8, 13, 19] : [4, 7, 11]
        let d = dots[index]
        return Group {
            if marker {
                RoundedRectangle(cornerRadius: 2).fill(Color(hex: 0xFFD400).opacity(0.85)).frame(width: d * 0.55, height: d)
            } else {
                Circle().fill(Color(css: color)).frame(width: d, height: d)
            }
        }
    }

    private func toolButton<L: View>(active: Bool, label: String, @ViewBuilder icon: () -> L, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            icon().frame(width: 40, height: 40)
                .background(active ? Theme.accent.opacity(0.18) : Theme.surface2, in: RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(active ? Theme.accent : Theme.border))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    private func navButton(_ icon: String, disabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).font(.system(size: 28, weight: .semibold))
                .frame(width: 46, height: 72)
                .background(Color(hex: 0x141218, opacity: 0.55), in: RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .opacity(disabled ? 0.12 : 0.6)
        .disabled(disabled)
    }

    // MARK: - Sider

    /// Filene åpnes i rekkefølge etter avstand fra låten man åpner: først den, så nabolåtene
    /// utover (+1, −1, +2, −2 …). Siden vises så snart den er klar; resten kommer til mens
    /// man ser på den, og man blir stående på samme side mens listen fylles ut.
    private func buildPages() async {
        let numbers = setlist.numbers
        var slots: [(item: SetlistItem, file: FileRef)] = []
        for item in setlist.items where !item.isBreak {
            for f in item.files { slots.append((item, f)) }
        }
        guard !slots.isEmpty else {
            loadingText = "Ingen noter å vise (er filene lastet ned?)."
            return
        }
        let first = startItemID.flatMap { id in slots.firstIndex { $0.item.id == id } } ?? 0
        var order = [first]
        var d = 1
        while order.count < slots.count {
            if first + d < slots.count { order.append(first + d) }
            if first - d >= 0 { order.append(first - d) }
            d += 1
        }

        var loaded = [[NotePage]?](repeating: nil, count: slots.count)
        var shown = false
        loadingMore = true
        defer { loadingMore = false }
        for (n, k) in order.enumerated() {
            if Task.isCancelled { return }
            if !shown { loadingText = "Henter noter … \(n + 1)/\(slots.count)" }
            let (item, f) = slots[k]
            var list: [NotePage] = []
            if let url = try? await store.ensureFile(f), let source = PageSource(url: url, ref: f) {
                list = (0..<source.pageCount).map { i in
                    NotePage(id: "\(f.id)_\(i)", itemID: item.id, song: numbers[item.id] ?? 0, title: item.title,
                             next: setlist.nextSongTitle(after: item.id), file: f, index: i, source: source)
                }
            }
            loaded[k] = list
            // Bygg sidelisten på nytt i setlistens rekkefølge – samme side og «tilbake»-side beholdes
            let currentID = pages.indices.contains(current) ? pages[current].id : nil
            let backID = backTo.flatMap { pages.indices.contains($0) ? pages[$0].id : nil }
            let all = loaded.flatMap { $0 ?? [] }
            pages = all
            if !shown {
                guard let firstPage = list.first, let idx = all.firstIndex(where: { $0.id == firstPage.id }) else { continue }
                shown = true
                current = idx
                Task { await showPage(idx) } // notatene hentes i bakgrunnen; resten av filene lastes videre
            } else {
                if let currentID, let i = all.firstIndex(where: { $0.id == currentID }) { current = i }
                if let backID { backTo = all.firstIndex { $0.id == backID } }
                if area != .zero { prefetchNeighbors(area: area) }
            }
            // Slipp til skjermen mellom hver fil, så siden tegnes og man kan bla imens
            try? await Task.sleep(nanoseconds: 15_000_000)
        }
        if !shown { loadingText = "Ingen noter å vise (er filene lastet ned?)." }
    }

    /// 1, 2, 3 eller 4 – hvor skarpt notebildet tegnes når siden er zoomet.
    private var zoomStep: Int { min(4, max(1, Int(zoom.rounded(.up)))) }

    /// Bredden siden tegnes i (piksler) for gitt plass og zoomtrinn.
    private func pixels(_ pg: NotePage, area: CGSize, step: Int = 1) -> CGFloat {
        let a = pg.source.aspect(pg.index)
        let w = max(1, min(area.width - 16, (area.height - 16) * a))
        return min(w * CGFloat(step) * UIScreen.main.scale, 4000) // tak for minnebruk
    }

    private func renderPage(_ pg: NotePage, area: CGSize, step: Int) async {
        self.area = area
        let px = pixels(pg, area: area, step: step)
        let image = await renderer.image(pg, pixels: px, keep: step == 1)
        guard pages.indices.contains(current), pages[current].id == pg.id else { return }
        pageImage = image
        if step == 1 { prefetchNeighbors(area: area) }
    }

    /// Tegner neste og forrige side i bakgrunnen, så de er klare når man blar.
    private func prefetchNeighbors(area: CGSize) {
        for k in [current + 1, current - 1] where pages.indices.contains(k) {
            renderer.prefetch(pages[k], pixels: pixels(pages[k], area: area))
        }
    }

    private func togglePencilEraser() {
        if tool == "eraser" { tool = toolBeforeEraser } else { toolBeforeEraser = tool; tool = "eraser" }
        showHint(tool == "eraser" ? "Viskelær" : (tool == "marker" ? "Markør" : "Penn"))
    }

    private func showPage(_ i: Int) async {
        flushSave()
        current = max(0, min(pages.count - 1, i))
        undo = []
        loaded = false
        zoom = 1
        let pg = pages[current]
        // Ferdigtegnet på forhånd? Da vises siden med en gang (ellers tom til den er tegnet).
        pageImage = area == .zero ? nil : renderer.cached(pg, pixels: pixels(pg, area: area))
        strokes = store.localNotes(fileID: pg.file.id, page: pg.index)
        loaded = true
        if let remote = await store.refreshNotes(fileID: pg.file.id, page: pg.index), pages[current].id == pg.id, !drawingNow {
            strokes = remote
        }
    }

    /// Pedal/tastatur: 1 = neste side, -1 = forrige, 0 = Esc.
    private func handleKey(_ key: Int) {
        if key == 0 {
            if showingSongs { withAnimation { showingSongs = false } } else { close() }
        } else {
            go(key)
        }
    }

    private func go(_ delta: Int) {
        let to = current + delta
        guard to >= 0, to < pages.count, !drawingNow else { return }
        Task { await showPage(to) }
    }

    /// Henter endringer fra bandet jevnlig mens siden vises.
    private func pollRemote() async {
        while !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled, pages.indices.contains(current), !drawingNow, saveTask == nil else { continue }
            let pg = pages[current]
            if let remote = await store.refreshNotes(fileID: pg.file.id, page: pg.index), pages[current].id == pg.id, !drawingNow {
                strokes = remote
            }
        }
    }

    // MARK: - Notater

    private func beginEdit() {
        undo.append(strokes)
        if undo.count > 50 { undo.removeFirst() }
    }

    private func commit(_ stroke: Stroke) {
        strokes.append(stroke)
        checkNoteSize()
        scheduleSave()
    }

    /// Firestore tar maks 1 MiB per side. Nær grensen tynnes strekene litt mer (synes ikke);
    /// er siden likevel for full, sies det fra – notatene lagres da bare på denne iPaden.
    private func checkNoteSize() {
        guard pages.indices.contains(current) else { return }
        if Ink.noteBytes(strokes) > Ink.noteThin {
            let a = pages[current].source.aspect(pages[current].index)
            let W = 1000.0, H = 1000.0 / Double(a) // sidepunkter i omtrent skjermstørrelse
            strokes = strokes.map { var s = $0; s.p = Ink.thin(s.p, width: W, height: H, minDist: 1.2); return s }
        }
        let bytes = Ink.noteBytes(strokes)
        if bytes > Ink.noteMax || strokes.count > Ink.maxStrokes {
            showHint("For mange notater på siden til å deles med bandet – visk ut noe")
        } else if bytes > Ink.noteWarn {
            showHint("Siden er snart full av notater")
        }
    }

    private func erase(_ remaining: [Stroke]) {
        guard remaining.count != strokes.count else { return }
        strokes = remaining
        scheduleSave()
    }

    private func undoLast() {
        guard let previous = undo.popLast() else { return }
        strokes = previous
        scheduleSave()
    }

    private func scheduleSave() {
        saveTask?.cancel()
        let pg = pages[current]
        let snapshot = strokes
        saveTask = Task {
            try? await Task.sleep(nanoseconds: 700_000_000)
            guard !Task.isCancelled else { return }
            store.saveNotes(snapshot, fileID: pg.file.id, page: pg.index)
            saveTask = nil
        }
    }

    private func flushSave() {
        guard let task = saveTask, pages.indices.contains(current) else { return }
        task.cancel()
        saveTask = nil
        let pg = pages[current]
        store.saveNotes(strokes, fileID: pg.file.id, page: pg.index)
    }

    // MARK: - Låtoversikt

    private var songList: some View {
        let numbers = setlist.numbers
        let currentItem = pages.indices.contains(current) ? pages[current].itemID : nil
        return VStack(alignment: .leading, spacing: 0) {
            Eyebrow(text: "Hopp til låt", color: Theme.muted).padding(.horizontal, 12).padding(.top, 10).padding(.bottom, 6)
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(spacing: 2) {
                        ForEach(setlist.items) { item in
                            if item.isBreak {
                                Text((item.title.isEmpty ? "Pause" : item.title).uppercased())
                                    .font(.system(size: 10.5, weight: .bold)).tracking(2.4).foregroundStyle(Theme.accent)
                                    .frame(maxWidth: .infinity).padding(.vertical, 6)
                                    .overlay(alignment: .top) { Rectangle().fill(Theme.accent.opacity(0.35)).frame(height: 1) }
                                    .overlay(alignment: .bottom) { Rectangle().fill(Theme.accent.opacity(0.35)).frame(height: 1) }
                                    .padding(.horizontal, 10).padding(.vertical, 4)
                            } else {
                                let has = pages.contains { $0.itemID == item.id }
                                let isCurrent = item.id == currentItem
                                Button { jump(to: item.id) } label: {
                                    HStack(spacing: 12) {
                                        Text("\(numbers[item.id] ?? 0)").font(.system(size: 16, weight: .heavy).monospacedDigit())
                                            .foregroundStyle(Theme.accent).frame(minWidth: 26, alignment: .trailing)
                                        Text(item.title.isEmpty ? "–" : item.title).font(.system(size: 16, weight: .semibold)).lineLimit(1)
                                        Spacer(minLength: 8)
                                        if !item.key.isEmpty { Text(item.key).font(.system(size: 13, weight: .bold)).foregroundStyle(Theme.muted) }
                                        if !has { Text(loadingMore && !item.files.isEmpty ? "laster …" : "ingen noter").font(.system(size: 11)).foregroundStyle(Theme.muted) }
                                    }
                                    .foregroundStyle(Theme.text)
                                    .padding(.horizontal, 10).frame(minHeight: 46)
                                    .background(isCurrent ? Theme.accent.opacity(0.14) : Color.clear, in: RoundedRectangle(cornerRadius: 10))
                                    .overlay(alignment: .leading) { if isCurrent { Rectangle().fill(Theme.accent).frame(width: 3) } }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(!has)
                                .opacity(has ? 1 : 0.4)
                                .id(item.id)
                            }
                        }
                    }
                    .padding(.horizontal, 6).padding(.bottom, 8)
                }
                .onAppear { if let currentItem { proxy.scrollTo(currentItem, anchor: .center) } }
            }
        }
        .frame(width: 400, height: min(560, CGFloat(setlist.items.count) * 48 + 64))
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.border))
        .shadow(color: .black.opacity(0.7), radius: 30, y: 16)
    }

    private func jump(to itemID: String) {
        guard let to = pages.firstIndex(where: { $0.itemID == itemID }) else { return }
        withAnimation { showingSongs = false }
        if pages[current].itemID != itemID {
            let from = current
            withAnimation { backTo = from }
            Task {
                try? await Task.sleep(nanoseconds: 7_000_000_000)
                withAnimation { if backTo == from { backTo = nil } }
            }
        }
        Task { await showPage(to) }
    }

    private func jumpBack() {
        guard let target = backTo else { return }
        withAnimation { backTo = nil }
        Task { await showPage(target) }
    }

    private func showHint(_ text: String) {
        withAnimation { hint = text }
        Task {
            try? await Task.sleep(nanoseconds: 3_200_000_000)
            withAnimation { if hint == text { hint = nil } }
        }
    }

    private func toolHint() {
        if !fingerDraws && !pencilSeen {
            showHint("Tegn med Apple Pencil – eller trykk «Tegn» for å tegne med fingeren/musen.")
        }
    }

    private func close() {
        flushSave()
        dismiss()
    }
}

/* ---------- Tegneflaten (UIKit for presis Pencil-håndtering) ---------- */

/// Innstillinger og tilbakekall for tegneflaten.
struct InkConfig {
    var tool: String
    var color: String
    var fingerDraws: Bool
    var enabled: Bool
    var penWidth: Double = Ink.penWidth
    var markerWidth: Double = Ink.markerWidth
    var onStroke: (Stroke) -> Void
    var onErase: ([Stroke]) -> Void
    var onBegin: () -> Void
    var onDrawingChange: (Bool) -> Void
    var onSwipe: (Int) -> Void
    var onTap: (CGFloat) -> Void
    var onPencil: () -> Void = {}
    var onPencilDoubleTap: () -> Void = {}
}

/// Én noteside som kan zoomes (to fingre) og flyttes (én finger når den er zoomet).
/// Apple Pencil tegner alltid – også mens siden er zoomet.
struct NotePageCanvas: UIViewRepresentable {
    var pageID: String
    var pageSize: CGSize
    var image: UIImage?
    var strokes: [Stroke]
    var ink: InkConfig
    var onZoom: (CGFloat) -> Void
    var onKey: (Int) -> Void = { _ in }

    func makeUIView(context: Context) -> ZoomPageView { ZoomPageView() }

    func updateUIView(_ v: ZoomPageView, context: Context) {
        v.onZoom = onZoom
        v.onKey = onKey
        v.setPage(id: pageID, size: pageSize)
        if v.imageView.image !== image { v.imageView.image = image }
        v.ink.config = ink
        v.ink.setStrokes(strokes)
        v.updateGestures()
        v.claimKeys()
    }
}

final class ZoomPageView: UIScrollView, UIScrollViewDelegate {
    let page = UIView()
    let imageView = UIImageView()
    let ink = InkView()
    var onZoom: ((CGFloat) -> Void)?
    var onKey: ((Int) -> Void)?
    private var pageID = ""
    private var pageSize = CGSize.zero

    override init(frame: CGRect) {
        super.init(frame: frame)
        delegate = self
        minimumZoomScale = 1
        maximumZoomScale = 4
        bouncesZoom = true
        showsHorizontalScrollIndicator = false
        showsVerticalScrollIndicator = false
        contentInsetAdjustmentBehavior = .never
        delaysContentTouches = false
        allowsKeyboardScrolling = false // piltastene blar i notene, de skal ikke flytte siden
        backgroundColor = .clear
        // Bare fingre styrer zoom og flytting – pennen skal alltid tegne
        let fingers = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
        panGestureRecognizer.allowedTouchTypes = fingers
        pinchGestureRecognizer?.allowedTouchTypes = fingers

        page.backgroundColor = .white
        page.layer.shadowColor = UIColor.black.cgColor
        page.layer.shadowOpacity = 0.6
        page.layer.shadowRadius = 20
        page.layer.shadowOffset = CGSize(width: 0, height: 8)
        imageView.contentMode = .scaleToFill
        page.addSubview(imageView)
        page.addSubview(ink)
        addSubview(page)
        ink.onPencilStroke = { [weak self] drawing in
            // Håndflaten skal ikke flytte siden mens man skriver
            guard let self else { return }
            self.isScrollEnabled = !drawing
        }

        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(doubleTapped(_:)))
        doubleTap.numberOfTapsRequired = 2
        doubleTap.allowedTouchTypes = fingers
        doubleTap.delaysTouchesEnded = false // vanlige trykk (bla i kanten) skal ikke vente
        addGestureRecognizer(doubleTap)
    }

    required init?(coder: NSCoder) { fatalError() }

    // MARK: Bluetooth-pedal og tastatur
    // Tastene tas imot her (UIKit), ikke via SwiftUI-fokus: fokuset kan forsvinne når man
    // trykker på knapper eller åpner låtlisten, og da sluttet pedalen å virke.
    // Siden henter tilbake tastene ved hver oppdatering og hver berøring.

    override var canBecomeFirstResponder: Bool { true }

    func claimKeys() {
        guard window != nil, !isFirstResponder else { return }
        becomeFirstResponder()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil { DispatchQueue.main.async { [weak self] in self?.claimKeys() } }
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        claimKeys()
        super.touchesBegan(touches, with: event)
    }

    /// De fleste pedaler (AirTurn, PageFlip, iRig BlueTurn m.fl.) sender piltaster eller
    /// Page Up/Down i tastaturmodus; noen sender mellomrom, Enter eller Backspace.
    private static let nextKeys: Set<UIKeyboardHIDUsage> = [
        .keyboardRightArrow, .keyboardDownArrow, .keyboardPageDown, .keyboardSpacebar,
        .keyboardReturnOrEnter, .keypadEnter, .keyboardReturn,
    ]
    private static let prevKeys: Set<UIKeyboardHIDUsage> = [
        .keyboardLeftArrow, .keyboardUpArrow, .keyboardPageUp, .keyboardDeleteOrBackspace,
    ]

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var rest = Set<UIPress>()
        for press in presses {
            guard let code = press.key?.keyCode, press.key?.modifierFlags.contains(.command) != true else {
                rest.insert(press)
                continue
            }
            if Self.nextKeys.contains(code) { onKey?(1) }
            else if Self.prevKeys.contains(code) { onKey?(-1) }
            else if code == .keyboardEscape { onKey?(0) }
            else { rest.insert(press) }
        }
        if !rest.isEmpty { super.pressesBegan(rest, with: event) }
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = presses.filter { p in
            guard let code = p.key?.keyCode else { return true }
            return !(Self.nextKeys.contains(code) || Self.prevKeys.contains(code) || code == .keyboardEscape)
        }
        if !rest.isEmpty { super.pressesEnded(rest, with: event) }
    }

    var zoomed: Bool { zoomScale > 1.01 }

    func setPage(id: String, size: CGSize) {
        guard id != pageID || size != pageSize else { return }
        pageID = id
        pageSize = size
        setZoomScale(1, animated: false)
        page.frame = CGRect(origin: .zero, size: size)
        page.layer.shadowPath = UIBezierPath(rect: page.bounds).cgPath
        imageView.frame = page.bounds
        ink.frame = page.bounds
        ink.setZoom(1)
        contentSize = size
        centerPage(resetOffset: true)
    }

    func updateGestures() {
        panGestureRecognizer.isEnabled = zoomed
        // Med «Tegn» på tegner én finger, så flytting krever to
        panGestureRecognizer.minimumNumberOfTouches = ink.config?.fingerDraws == true ? 2 : 1
        ink.zoomed = zoomed
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        centerPage(resetOffset: !zoomed)
    }

    /// Holder siden midt i flaten når den er mindre enn flaten.
    private func centerPage(resetOffset: Bool) {
        let w = page.frame.width, h = page.frame.height
        let ix = max(0, (bounds.width - w) / 2), iy = max(0, (bounds.height - h) / 2)
        let inset = UIEdgeInsets(top: iy, left: ix, bottom: iy, right: ix)
        if contentInset != inset { contentInset = inset }
        if resetOffset {
            let offset = CGPoint(x: -ix, y: -iy)
            if contentOffset != offset { contentOffset = offset }
        }
    }

    @objc private func doubleTapped(_ g: UITapGestureRecognizer) {
        if zoomed {
            setZoomScale(1, animated: true)
        } else {
            let p = g.location(in: page)
            let s: CGFloat = 2.5
            let size = CGSize(width: bounds.width / s, height: bounds.height / s)
            zoom(to: CGRect(x: p.x - size.width / 2, y: p.y - size.height / 2, width: size.width, height: size.height), animated: true)
        }
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { page }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        centerPage(resetOffset: false)
        updateGestures()
    }

    func scrollViewDidEndZooming(_ scrollView: UIScrollView, with view: UIView?, atScale scale: CGFloat) {
        if scale <= 1.01 { centerPage(resetOffset: true) }
        updateGestures()
        ink.setZoom(scale) // skarpe streker også når siden er forstørret
        onZoom?(scale)
    }
}

/// Et lag som tegner en liste med streker (ferdige streker, eller den som tegnes nå).
final class StrokeLayerView: UIView {
    var strokes: [Stroke] = []
    var extra: Stroke? // strek som tegnes nå, inkl. forventede punkter

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
        isUserInteractionEnabled = false
        contentMode = .redraw
    }

    required init?(coder: NSCoder) { fatalError() }

    override func draw(_ rect: CGRect) {
        guard let ctx = UIGraphicsGetCurrentContext() else { return }
        for st in strokes where Ink.bounds(st, in: bounds).intersects(rect) {
            Ink.draw(st, in: bounds, context: ctx)
        }
        if let extra { Ink.draw(extra, in: bounds, context: ctx) }
    }
}

final class InkView: UIView, UIPencilInteractionDelegate {
    var config: InkConfig?
    var zoomed = false
    var onPencilStroke: ((Bool) -> Void)?
    private(set) var strokes: [Stroke] = []

    private let committed = StrokeLayerView()  // ferdige streker: tegnes bare når de endres
    private let live = StrokeLayerView()       // streken som tegnes nå
    private var activeTouch: UITouch?
    private var current: Stroke?
    private var predicted: [Double] = []
    private var lastDirty = CGRect.null
    private var erasing = false
    private var swipeStart: CGPoint?
    private var zoom: CGFloat = 1
    // Håndflate: når Apple Pencil er i bruk, blar ikke fingertrykk i kantene (håndflaten som
    // legges ned før pennen treffer, ga utilsiktede sidebytter). Sveip blar fortsatt, men ikke
    // rett etter at pennen har vært i bruk.
    private var pencilSeen = false
    private var lastPencil: CFTimeInterval = 0

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isMultipleTouchEnabled = true // så håndflaten ikke blokkerer pennen
        addSubview(committed)
        addSubview(live)
        let pencil = UIPencilInteraction()
        pencil.delegate = self
        addInteraction(pencil)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        if committed.frame != bounds {
            committed.frame = bounds
            live.frame = bounds
            committed.setNeedsDisplay()
            live.setNeedsDisplay()
        }
    }

    func setStrokes(_ new: [Stroke]) {
        guard new != strokes else { return }
        strokes = new
        committed.strokes = new
        committed.setNeedsDisplay()
    }

    /// Tegner lagene i høyere oppløsning når siden er zoomet (med et tak for minnebruk).
    func setZoom(_ scale: CGFloat) {
        zoom = max(1, scale)
        let screen = UIScreen.main.scale
        let maxPixels: CGFloat = 3200
        let factor = min(screen * zoom, max(screen, maxPixels / max(1, bounds.width)))
        guard committed.contentScaleFactor != factor else { return }
        committed.contentScaleFactor = factor
        live.contentScaleFactor = factor
        committed.setNeedsDisplay()
        live.setNeedsDisplay()
    }

    // Dobbelttrykk på Apple Pencil (2. generasjon og nyere): bytt mellom viskelær og penn
    func pencilInteractionDidTap(_ interaction: UIPencilInteraction) {
        guard UIPencilInteraction.preferredTapAction != .ignore else { return }
        config?.onPencilDoubleTap()
    }

    private func draws(_ touch: UITouch) -> Bool {
        guard let config, config.enabled else { return false }
        return touch.type == .pencil || config.fingerDraws
    }

    private func point(_ t: UITouch) -> [Double] {
        let p = t.preciseLocation(in: self)
        let w = Double(max(1, bounds.width))
        let h = Double(max(1, bounds.height))
        let x: Double = min(1.0, max(0.0, Double(p.x) / w))
        let y: Double = min(1.0, max(0.0, Double(p.y) / h))
        var pressure: Double = 0.5
        if t.type == .pencil, t.maximumPossibleForce > 0 {
            let f = Double(t.force) / Double(t.maximumPossibleForce)
            pressure = min(1.0, max(0.05, f))
        }
        let rx: Double = (x * 10000).rounded() / 10000
        let ry: Double = (y * 10000).rounded() / 10000
        let rp: Double = (pressure * 100).rounded() / 100
        return [rx, ry, rp]
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard let config else { return }
        if activeTouch != nil { return } // tegner allerede – ignorer håndflate og andre fingre
        let pencil = touches.first { $0.type == .pencil }
        guard let t = pencil ?? touches.first else { return }
        if t.type == .pencil {
            config.onPencil()
            pencilSeen = true
            lastPencil = CACurrentMediaTime()
        }
        if draws(t) {
            activeTouch = t
            swipeStart = nil
            config.onBegin()
            config.onDrawingChange(true)
            if t.type == .pencil { onPencilStroke?(true) }
            if config.tool == "eraser" { erasing = true; eraseAt(t); return }
            current = config.tool == "marker"
                ? Stroke(t: "marker", c: Ink.markerColor, w: config.markerWidth, p: point(t))
                : Stroke(t: "pen", c: config.color, w: config.penWidth, p: point(t))
            predicted = []
            lastDirty = .null
            refreshLive()
        } else if (event?.allTouches?.count ?? 1) > 1 {
            swipeStart = nil // to fingre = zoom, ikke bla
        } else {
            swipeStart = t.location(in: self)
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        if (event?.allTouches?.count ?? 1) > 1 && activeTouch == nil { swipeStart = nil }
        guard let t = activeTouch, touches.contains(t) else { return }
        let samples = event?.coalescedTouches(for: t) ?? [t]
        if erasing {
            for c in samples { eraseAt(c) }
            return
        }
        guard current != nil else { return }
        for c in samples { current?.p.append(contentsOf: point(c)) }
        // Forventede punkter tegnes midlertidig – gjør at streken henger med pennen
        predicted = (event?.predictedTouches(for: t) ?? []).flatMap { point($0) }
        refreshLive()
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard let config else { return }
        if let t = activeTouch {
            guard touches.contains(t) else { return }
            if var s = current {
                let W = Double(max(1, bounds.width)), H = Double(max(1, bounds.height))
                s.p = Ink.thin(s.p, width: W, height: H, minDist: 0.6 / Double(zoom))
                strokes.append(s)
                committed.strokes = strokes
                committed.setNeedsDisplay(Ink.bounds(s, in: bounds))
                config.onStroke(s)
            }
            finishDrawing()
            return
        }
        guard let t = touches.first else { return }
        if let start = swipeStart, !zoomed {
            let end = t.location(in: self)
            let dx = end.x - start.x, dy = end.y - start.y
            let palmGuard = pencilSeen && t.type != .pencil
            if abs(dx) > 50 && abs(dx) > abs(dy) {
                if !(palmGuard && CACurrentMediaTime() - lastPencil < 0.7) { config.onSwipe(dx < 0 ? 1 : -1) }
            } else if abs(dx) < 10 && abs(dy) < 10 && !palmGuard {
                config.onTap(end.x / max(CGFloat(1), bounds.width))
            }
        }
        swipeStart = nil
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        if let t = activeTouch {
            guard touches.contains(t) else { return }
            finishDrawing()
        }
        swipeStart = nil
    }

    private func finishDrawing() {
        let wasPencil = activeTouch?.type == .pencil
        activeTouch = nil
        current = nil
        predicted = []
        erasing = false
        live.extra = nil
        live.setNeedsDisplay(lastDirty.isNull ? bounds : lastDirty)
        lastDirty = .null
        config?.onDrawingChange(false)
        if wasPencil {
            onPencilStroke?(false)
            lastPencil = CACurrentMediaTime()
        }
    }

    /// Tegner bare området rundt de nyeste punktene på nytt.
    private func refreshLive() {
        guard var s = current else { return }
        s.p.append(contentsOf: predicted)
        live.extra = s
        let tail = Ink.bounds(s, from: max(0, s.p.count / 3 - 6 - predicted.count / 3), in: bounds)
        let dirty = tail.union(lastDirty)
        lastDirty = tail
        live.setNeedsDisplay(dirty.isNull ? bounds : dirty)
    }

    private func eraseAt(_ t: UITouch) {
        let p = t.location(in: self)
        let W = Double(bounds.width), H = Double(bounds.height)
        let px = Double(p.x), py = Double(p.y)
        let radius: Double = 14 / Double(zoom) // samme størrelse på skjermen uansett zoom
        let keep = strokes.filter { st in
            var i = 0
            while i + 1 < st.p.count {
                let dx: Double = st.p[i] * W - px
                let dy: Double = st.p[i + 1] * H - py
                let limit: Double = radius + st.w * W / 2
                if (dx * dx + dy * dy).squareRoot() < limit { return false }
                i += 3
            }
            return true
        }
        if keep.count != strokes.count {
            strokes = keep
            committed.strokes = keep
            committed.setNeedsDisplay()
            config?.onErase(keep)
        }
    }
}
