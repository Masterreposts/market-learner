chrome.action.onClicked.addListener(()=>chrome.tabs.create({url:"board.html"}));
// Open the board on every browser session, so the loop starts without a click.
chrome.runtime.onStartup.addListener(()=>chrome.tabs.create({url:"board.html"}));
chrome.runtime.onInstalled.addListener(()=>chrome.tabs.create({url:"board.html"}));
