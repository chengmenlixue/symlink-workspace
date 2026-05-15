import * as vscode from 'vscode';
import { SymlinkWorkspaceViewProvider } from './symlinkWorkspaceViewProvider';

export function activate(context: vscode.ExtensionContext) {
  const provider = new SymlinkWorkspaceViewProvider(context);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SymlinkWorkspaceViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('symlinkWorkspace.setSourceRoot', () => provider.addSourceRoots()),
    vscode.commands.registerCommand('symlinkWorkspace.refresh', () => provider.refresh()),
  );
}

export function deactivate() {}
