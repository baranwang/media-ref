import AppIntents
import UIKit

// Siri asks for the title: the metadata processor only allows AppEntity/AppEnum parameters in a phrase,
// then hands it to JS through the app's own URL scheme.
struct SearchMediaIntent: AppIntent {
  static let title: LocalizedStringResource = "Search MediaRef"
  static let openAppWhenRun = true

  @Parameter(title: "Title", requestValueDialog: "What do you want to watch?")
  var query: String

  @MainActor
  func perform() async throws -> some IntentResult {
    var url = URLComponents()
    url.scheme = "mediaref"
    url.host = "search"
    url.queryItems = [URLQueryItem(name: "q", value: query)]
    await UIApplication.shared.open(url.url!)
    return .result()
  }
}

struct MediaRefShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: SearchMediaIntent(),
      phrases: [
        "Find a show in \(.applicationName)",
        "Search \(.applicationName)",
        "Find where to watch with \(.applicationName)",
        "Look up a show with \(.applicationName)",
      ],
      shortTitle: "Search",
      systemImageName: "magnifyingglass"
    )
  }
}
