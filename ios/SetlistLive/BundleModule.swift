import Foundation

// Kun for SetlistLive.xcodeproj (Xcode Cloud): i Swift Playgrounds-pakken lager
// SwiftPM `Bundle.module` selv. I et vanlig Xcode-prosjekt ligger ressursene i appen.
extension Bundle {
    static var module: Bundle { .main }
}
