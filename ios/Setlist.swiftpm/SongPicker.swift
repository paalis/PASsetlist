import SwiftUI

/// Hent låter fra andre setlister (samme regler som nettsiden): alle låter i alle
/// setlister, hver låt én gang. Filer og Pencil-notater deles med originalen.
@MainActor
struct SongPickerSheet: View {
    @Binding var target: Setlist
    var onAdded: (Int) -> Void = { _ in }
    @EnvironmentObject private var store: Store
    @Environment(\.dismiss) private var dismiss

    @State private var query = ""
    @State private var selected: Set<String> = []
    @State private var library: [LibrarySong] = []

    struct Source: Hashable {
        let id: String
        let name: String
    }

    struct LibrarySong: Identifiable {
        let id: String // nøkkel: tittel + artist
        var item: SetlistItem
        var lists: [Source]
    }

    var body: some View {
        NavigationStack {
            List {
                if others.isEmpty {
                    Text("Ingen låter i andre setlister ennå.").foregroundStyle(Theme.muted)
                } else if shown.isEmpty {
                    Text("Ingen treff på «\(query)».").foregroundStyle(Theme.muted)
                }
                Section {
                    ForEach(shown) { song in row(song) }
                } footer: {
                    if !others.isEmpty {
                        Text("Filer og Pencil-notater deles med originalen – det du tegner, vises begge steder.")
                    }
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Søk etter tittel eller artist")
            .scrollContentBackground(.hidden)
            .background(Theme.surface)
            .toolbar {
                ToolbarItem(placement: .principal) { PosterText(text: "Fra andre setlister", size: 22) }
                ToolbarItem(placement: .cancellationAction) { Button("Avbryt") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(selected.isEmpty ? "Legg til" : "Legg til \(selected.count)") { add() }
                        .bold()
                        .disabled(selected.isEmpty)
                }
            }
        }
        .onAppear { library = Self.build(store.setlists) }
    }

    // MARK: - Rad

    private func row(_ song: LibrarySong) -> some View {
        let on = selected.contains(song.id)
        let i = song.item
        let meta = [i.artist, i.key.isEmpty ? "" : "Toneart \(i.key)", i.durationMs > 0 ? formatDuration(i.durationMs) : "",
                    i.files.isEmpty ? "" : "\(i.files.count) \(i.files.count == 1 ? "fil" : "filer")"]
            .filter { !$0.isEmpty }
            .joined(separator: " · ")
        let from = song.lists.filter { $0.id != target.id }.map(\.name).joined(separator: ", ")
        return Button {
            if on { selected.remove(song.id) } else { selected.insert(song.id) }
        } label: {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: on ? "checkmark.circle.fill" : "circle")
                    .font(.title3)
                    .foregroundStyle(on ? Theme.accent : Theme.muted)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 8) {
                        Text(i.title).font(.headline).foregroundStyle(Theme.text)
                        if inTarget.contains(song.id) {
                            Text("Allerede med")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 7).padding(.vertical, 2)
                                .background(Color.white.opacity(0.08), in: Capsule())
                                .foregroundStyle(Theme.muted)
                        }
                    }
                    if !meta.isEmpty { Text(meta).font(.subheadline).foregroundStyle(Theme.muted) }
                    Text("Fra: \(from)").font(.caption).foregroundStyle(Theme.muted.opacity(0.75))
                }
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(on ? Theme.accent.opacity(0.1) : nil)
    }

    // MARK: - Data

    /// Låter som finnes i minst én annen setliste enn den vi legger til i.
    private var others: [LibrarySong] {
        library.filter { $0.lists.contains { $0.id != target.id } }
    }

    private var shown: [LibrarySong] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !q.isEmpty else { return others }
        return others.filter { $0.item.title.lowercased().contains(q) || $0.item.artist.lowercased().contains(q) }
    }

    private var inTarget: Set<String> {
        Set(target.items.filter { !$0.isBreak }.map(Self.songKey))
    }

    private func add() {
        // Samme rekkefølge som i listen (alfabetisk); filene deles med originalen
        let chosen = library.filter { selected.contains($0.id) }
        for song in chosen {
            var copy = song.item
            copy.id = makeID()
            copy.type = "song"
            target.items.append(copy)
        }
        onAdded(chosen.count)
        dismiss()
    }

    static func songKey(_ i: SetlistItem) -> String {
        func norm(_ s: String) -> String {
            s.lowercased().components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
        }
        return "\(norm(i.title))|\(norm(i.artist))"
    }

    /// Versjonen fra den sist endrede setlisten brukes; felt den mangler (filer,
    /// toneart, tid, notat) hentes fra eldre versjoner.
    static func build(_ setlists: [Setlist]) -> [LibrarySong] {
        var map: [String: LibrarySong] = [:]
        for sl in setlists.sorted(by: { $0.updatedAt > $1.updatedAt }) {
            let source = Source(id: sl.id, name: sl.name.isEmpty ? "Uten navn" : sl.name)
            for item in sl.items where !item.isBreak {
                guard !item.title.trimmingCharacters(in: .whitespaces).isEmpty else { continue }
                let key = songKey(item)
                if var entry = map[key] {
                    if entry.item.files.isEmpty && !item.files.isEmpty { entry.item.files = item.files }
                    if entry.item.key.isEmpty { entry.item.key = item.key }
                    if entry.item.durationMs == 0 { entry.item.durationMs = item.durationMs }
                    if entry.item.notes.isEmpty { entry.item.notes = item.notes }
                    if !entry.lists.contains(source) { entry.lists.append(source) }
                    map[key] = entry
                } else {
                    map[key] = LibrarySong(id: key, item: item, lists: [source])
                }
            }
        }
        return map.values.sorted { $0.item.title.localizedCaseInsensitiveCompare($1.item.title) == .orderedAscending }
    }
}
