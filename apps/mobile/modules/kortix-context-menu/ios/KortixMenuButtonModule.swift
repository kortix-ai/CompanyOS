import ExpoModulesCore

/// The composer's `+`: a tap opens the system menu above the button
/// (`KortixMenuButtonView`).
public final class KortixMenuButtonModule: Module {
  public func definition() -> ModuleDefinition {
    Name("KortixMenuButton")

    View(KortixMenuButtonView.self) {
      Events("onPressAction")

      Prop("actions") { (view, actions: [ContextMenuAction]) in
        view.actions = actions
      }

      Prop("menuGap") { (view, gap: Double?) in
        view.menuGap = CGFloat(gap ?? 8)
      }

      Prop("enabled") { (view, enabled: Bool?) in
        view.setEnabled(enabled ?? true)
      }
    }
  }
}
