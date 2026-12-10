# Lite Tracker

A small SillyTavern extension that keeps story values, such as wealth, reputation or a kingdom's population, in a floating panel. The AI sees every tracker's current value and meaning on every turn, and changes a tracker only when something in the story justifies it.

## Install

1. In SillyTavern, open **Extensions** (the stacked blocks icon) and click **Install extension**.
2. Paste `https://github.com/leonlienid-afk/ST---Lite-Tracker` and install.
3. Reload SillyTavern. The **Trackers** panel appears at the top right.

## Use

- **Add a tracker** with **+**. Give it a name, a starting value and a short description of what it means, for example *Wealth: money and net worth, liquid and non-liquid assets*. Choose **Text** for values like *Kingdom status: At peace*.
- **The checkbox** on each tracker decides whether the AI may change it. Unchecked trackers stay in the prompt as fixed facts.
- **Each row** shows the current value and its most recent change. A change from the latest reply is highlighted. The arrow opens the full history.
- **The pencil** edits the name, description or value. A value you set by hand is recorded in the history with your reason.
- **The wand** asks the AI to review every checked tracker in its next reply. It switches itself off once that reply arrives.
- **Moving the panel:** drag it by its title. **–** collapses it, and **×** hides it. Bring it back from the magic wand menu next to the chat box.

Trackers belong to the chat they were made in.

## How the AI changes a tracker

At the end of a reply, the AI writes one line per change:

```
[Wealth +1000: tournament prize]
[Wealth -250: new broom]
[Kingdom Status = At war: the north invades]
```

The extension does the arithmetic and hides these lines in the chat. They stay in the message text, so you can still see and edit them with the message's edit button. You can also write a tag in your own message.

Values are always worked out from the tags in the messages currently in the chat, plus your manual changes. Swiping, editing or deleting a message corrects the totals automatically, and hidden messages don't count.

## Tips

- If your preset has a step-by-step reasoning prompt, add a line such as *"Trackers: did events in this reply change a changeable tracker? If so, add its tag line at the end. If a tracker review was requested, check every changeable tracker."* Without it, some models forget trackers in long chats.
- If you track Celestial Grimoire points with `[CP +100: reason]` tags, a tracker named **CP** adds them up automatically. Those tags are then hidden in the chat, like any other tracker tag.
- Renaming a tracker keeps the old name working for tags already in the chat.

## Settings

Under **Extensions → Lite Tracker**:

- Show or hide the panel.
- Hide or show change tags in the chat.
- Choose how many messages from the end of the prompt the trackers are inserted (default 1).
- Reset the panel's position.
