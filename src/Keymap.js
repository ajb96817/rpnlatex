
// All editor keybindings are in here (in keybinding_table).  This maps each editor
// mode to a set of keyname->command bindings.  The 'commands' are in a simple macro
// language of one or more action strings separated by semicolons.  Each action
// invokes one of the do_* methods of InputContext.  The actions can have extra
// arguments which are passed as strings to these methods.
//
// Some special pseudo-commands are available:
//   - [alpha], [digit], [alnum]: matches single letters/numbers/both
//   - [delegate]: dispatch to a different mode's keymap (like keymap inheritance)
//   - [default]: matches any input not explicitly in the keymap; [delegate] takes
//                precedence over this if present
//   - alias x: treat it as if the keystroke was 'x' instead (within the current mode)
//   - alias newmode x: treat it as keystroke 'x' within mode 'newmode'


// Utility class for translating key inputs into editor commands.
class Keymap {
  constructor() {
    this.bindings = keybinding_table;
    this.allow_meta_greek_letters = false;  // enable/disable meta-key Greek input
  }

  // Convert a Javascript KeyboardEvent into a simple keyname string.
  // Return null if the key event is to be ignored (like isolated Shift
  // or Ctrl presses).  Otherwise, the returned keyname is to be used directly
  // to look up commands in the Keymap.
  // NOTE: If Shift+Ctrl are both used, the combination will be
  // 'Ctrl+Shift+A', not 'Shift+Ctrl+A'.
  keyname_from_event(event) {
    let key = event.key;
    // No Alt key combinations are handled (they don't work well cross-browser).
    // Meta key combinations are aliased to the Ctrl commands to support things
    // like Cmd-Z on MacOS.
    if(event.altKey)
      return null;
    // Pass through Alt+3, etc. to avoid interfering with browser tab
    // switching shortcuts.  Ctrl+[digit] is still allowed.
    if(event.metaKey && /^\d$/.test(key))
      return null;
    // Greek letters via Meta / Ctrl+Shift+Meta (lowercase)
    // or Ctrl+Meta / Shift+Meta (uppercase).
    if(this.allow_meta_greek_letters &&
       event.metaKey && /^[a-zA-Z]$/.test(key)) {
      const uppercase = event.ctrlKey != event.shiftKey;
      return 'Greek+' + (uppercase ? key.toUpperCase() : key);
    }
    // Ignore isolated modifier keypresses.
    if(['Meta', 'Shift', 'Alt', 'Control', 'Ctrl+Control', 'Ctrl+Meta'
       ].includes(key))
      return null;
    // Shifted keys: we want Shift+ArrowLeft, etc. but not Shift+U
    // or Shift+$.  We also want to be able to handle Ctrl+Shift+[digit],
    // but for some reason some Ctrl+Shift digits are inconsistent:
    // we get Ctrl+Shift+@ for 2, but Ctrl+Shift+3 for 3, etc.
    // If using these combos in the future, need to account for this
    // (e.g. UK keyboards may have the pound sign, etc).
    if(event.shiftKey &&
       (key.startsWith('Arrow') ||
        ///^d$/.test(key) ||
        // For now, explicitly test for the key we want as Shift+Home etc.
        ['Enter', ' ', 'Backspace', 'PageUp', 'PageDown', 'Home', 'End'
        ].includes(key)))
      key = 'Shift+' + key;
    if(event.ctrlKey || event.metaKey)
      key = 'Ctrl+' + key;
    return key;
  }

  lookup_binding(mode, key, in_delegate_lookup = false) {
    const command = this._lookup_binding(mode, key, in_delegate_lookup);
    if(command && command.startsWith('alias ')) {
      // Corner case: "alias semicolon" doesn't work.  (Also "alias  " (space).)
      let [aliased_mode, aliased_key] = command.slice(6).split(' ');
      if(!aliased_key)
        [aliased_mode, aliased_key] = [mode, aliased_mode];  // 'alias x' without mode
      return this.lookup_binding(aliased_mode, aliased_key, in_delegate_lookup);
    }
    else return command;
  }

  _lookup_binding(mode, key, in_delegate_lookup = false) {
    const mode_map = this.bindings[mode];
    if(!mode_map)
      return null;  // unknown mode; shouldn't happen
    else if(mode_map[key])
      return mode_map[key];  // direct match
    else if(mode_map['[alpha]'] && /^[a-zA-Z]$/.test(key))
      return mode_map['[alpha]'];
    else if(mode_map['[digit]'] && /^[0-9]$/.test(key))
      return mode_map['[digit]'];
    else if(mode_map['Ctrl+[digit]'] && /^Ctrl\+[0-9]$/.test(key))
      return mode_map['Ctrl+[digit]'];  // special case / hack
    else if(mode_map['[alnum]'] && /^[a-zA-Z0-9]$/.test(key))
      return mode_map['[alnum]'];
    else if(mode_map['[delegate]'] && !in_delegate_lookup) {
      const command = this.lookup_binding(mode_map['[delegate]'], key, true);
      if(command) return command;
      // (fall through and try [default] if not found in the delegate keymap)
    }
    if(mode_map['[default]'])
      return mode_map['[default]'];
    else if(mode === 'base' || in_delegate_lookup)
      return null;
    else
      return 'cancel';
  }
}


const keybinding_table = {
  base: {
    // Letters and numbers immediately push onto the stack
    '[alnum]': "push_last_keypress",

    // Immediate action special keys
    'Escape': "config dock_helptext off",
    'Enter': "subscript",
    'Shift+Enter': "edit_item",
    'Backspace': "pop",
    'Shift+Backspace': "nip",
    ' ': "concat",
    'Shift+ ': "concat false",  // skip autoparenthesization
    '!': "push !;concat",  // creates a PostfixExpr, see Expr.concatenate()
    '^': "superscript",
    "`": "alias ^",
    '<': "infix <",
    '>': "infix >",
    '+': "infix +",
    '-': "autoparenthesize;infix -",
    ']': "make_bold",
    '[': "delimiters [ ]",
    '(': "delimiters ( )",
    '{': "delimiters \\{ \\}",

    // Document scrolling commands
    'ArrowUp': "change_document_selection -1",
    'ArrowDown': "change_document_selection +1",
    'PageUp': "change_document_selection -5",  // TODO: scroll based on viewport height instead
    'PageDown': "change_document_selection +5",
    'Home': "change_document_selection top",
    'End': "change_document_selection bottom",

    // Document selection shifting commands
    'Shift+ArrowUp': "shift_document_selection -1",
    'Shift+ArrowDown': "shift_document_selection +1",
    // TODO: Check these on all browsers/OSs; maybe use different keybindings
    'Shift+PageUp': "shift_document_selection -5",
    'Shift+PageDown': "shift_document_selection +5",
    'Shift+Home': "shift_document_selection top",
    'Shift+End': "shift_document_selection bottom",

    // Horizontal scrolling commands
    'ArrowRight': "scroll stack_panel horizontal 50",
    'ArrowLeft': "scroll stack_panel horizontal -50",
    'Shift+ArrowRight': "scroll document_panel horizontal 50",
    'Shift+ArrowLeft': "scroll document_panel horizontal -50",

    // Prefix keys
    'Tab': "mode stack",
    "'": "mode symbol",
    '.': "mode decoration",
    ',': "mode infix",
    '=': "mode relational",
    ')': "mode delimiters",
    ';': "mode greek",
    ':': "alias ;",  // for now, but may be reassigned to something else eventually
    '@': "mode calligraphic",
    '&': "mode script",
    '%': "mode blackboard",
    '/': "mode operator",
    '*': "mode coefficient",
    "\\": "start_text_entry algebraic_entry",
    "\"": "start_text_entry text_entry",
    '|': "mode array",
    '~': "mode tensor",
    '_': "start_dissect_mode",
    '#': "mode symbolic",
    '$': "mode config",
    '?': "toggle_popup help",

    // Ctrl-based shortcuts
    'Ctrl+0': "alias decoration 0",
    'Ctrl+1': "alias decoration 1",
    'Ctrl+2': "alias decoration 2",
    'Ctrl+3': "alias decoration 3",
    'Ctrl+4': "alias decoration 4",
    'Ctrl+a': "alias stack a",
    'Ctrl+b': "alias base ]",
    'Ctrl+c': "alias stack c",
    'Ctrl+d': "mode derivative",
    'Ctrl+D': "mode derivative_alt",
    'Ctrl+e': "alias operator e",  // exp(x): same as [/][e]
    'Ctrl+f': "parenthesize;push f;swap;function_call",
    'Ctrl+g': "parenthesize;push g;swap;function_call",
    'Ctrl+h': "hat hat",
    'Ctrl+i': "mode integral",
    'Ctrl+j': "alias stack j",
    'Ctrl+J': "alias stack J",  // undocumented
    'Ctrl+k': "alias stack k",
    'Ctrl+K': "alias stack K",  // undocumented
    'Ctrl+l': "alias stack l",
    'Ctrl+m': "alias decoration -",
    'Ctrl+n': "alias decoration r",
    'Ctrl+o': "alias operator o",
    'Ctrl+p': "alias base (",
    'Ctrl+q': "push \\hslash",  // [q]uantum Planck constant
    'Ctrl+r': "alias operator r",
    'Ctrl+R': "alias operator R",
    'Ctrl+s': "alias files s",
    'Ctrl+t': "autoparenthesize;push t;parenthesize;function_call",  // y -> y(t)
    'Ctrl+u': "alias `",
    'Ctrl+U': "alias operator Enter",  // undocumented: x_y^z
    'Ctrl+v': "alias stack v",
    'Ctrl+w': "alias stack w",
    'Ctrl+W': "alias stack W",
    'Ctrl+x': "autoparenthesize;push x;parenthesize;function_call",  // f -> f(x)
    'Ctrl+y': "push \\psi",
    'Ctrl+Y': "push \\Psi",
    'Ctrl+z': "alias stack z",
    'Ctrl+ ': "alias infix s",
    'Ctrl+,': "alias infix ,",
    'Ctrl+/': "alias operator a",
    "Ctrl+\\": "alias operator 1",
    'Ctrl+[': "alias operator [",
    'Ctrl+]': "alias decoration b",
    'Ctrl++': "increment 1",  // NOTE: Ctrl++ not currently inputtable, but Ctrl+= works
    'Ctrl+=': "increment 1",
    'Ctrl+-': "increment -1",
    "Ctrl+'": "alias decoration '",
    'Ctrl+.': "alias decoration .",
    'Ctrl+Backspace': "alias stack n",

    // Meta/Command keys can be used to enter Greek letters, unless something else in the
    // OS intercepts them.  In that case use [:][letter] or [;][letter].
    //   - Meta+letter => lowercase Greek
    //   - Ctrl+Shift+Meta+C => also lowercase (in case Meta+letter is in use by the OS)
    //   - Ctrl+Meta+a => uppercase Greek 
    //   - Shift+Meta+C => also uppercase Greek
    // Uppercase Greek letters that are the same as regular alphabet letters are omitted
    // here (B, etc.) to avoid taking over unneccessary keys.
    'Greek+a': "push \\alpha",      'Greek+b': "push \\beta",
    'Greek+c': "push \\xi",         'Greek+d': "push \\delta",
    'Greek+e': "push \\epsilon",    'Greek+f': "push \\phi",
    'Greek+g': "push \\gamma",      'Greek+h': "push \\eta",
    'Greek+i': "push \\iota",       'Greek+j': "push \\varphi",
    'Greek+k': "push \\kappa",      'Greek+l': "push \\lambda",
    'Greek+m': "push \\mu",         'Greek+n': "push \\nu",
    'Greek+o': "push \\omega",      'Greek+p': "push \\pi",
    'Greek+q': "push \\vartheta",   'Greek+r': "push \\rho",
    'Greek+s': "push \\sigma",      'Greek+t': "push \\tau",
    'Greek+u': "push \\upsilon",    'Greek+v': "push \\theta",
    'Greek+w': "push \\omega",      'Greek+x': "push \\chi",
    'Greek+y': "push \\psi",        'Greek+z': "push \\zeta",

    /*'Greek+A': "push A",*/        /*'Greek+B': "push B",*/
    'Greek+C': "push \\Xi",         'Greek+D': "push \\Delta",
    'Greek+E': "push \\varepsilon", 'Greek+F': "push \\Phi",
    'Greek+G': "push \\Gamma",      'Greek+H': "push \\mho",
    /*'Greek+I': "push I",*/        'Greek+J': "push \\Phi",
    'Greek+K': "push \\varkappa",   'Greek+L': "push \\Lambda",
    'Greek+M': "push \\varpi",      'Greek+N': "push \\nabla",
    'Greek+O': "push \\Omega",      'Greek+P': "push \\Pi",
    'Greek+Q': "push \\Theta",      'Greek+R': "push \\varrho",
    'Greek+S': "push \\Sigma",      'Greek+T': "push \\varsigma",
    'Greek+U': "push \\Upsilon",    'Greek+V': "push \\Theta",
    'Greek+W': "push \\Omega",      /*'Greek+X': "push X",*/
    'Greek+Y': "push \\Psi",        /*'Greek+Z': "push Z",*/
  },

  // File Manager mode
  files: {
    '[default]': "toggle_popup files",
    'd': "delete_selected_file",
    'D': "delete_all_files",
    'n': "start_new_file",
    'Enter': "load_selected_file",
    'x': "export_selected_file",
    's': "save_file",
    'Ctrl+s': "alias s",
    'S': "save_file_as",
    'R': "rename_selected_file",
    'ArrowUp': "select_adjacent_file -1",
    'ArrowDown': "select_adjacent_file 1",
    // TODO: PageUp/PageDown/Home/End
    'j': 'scroll files_panel vertical 25',
    'k': 'scroll files_panel vertical -25',
  },

  // User Guide mode
  help: {
    // Exit/dock user guide
    'q': "toggle_popup help",
    'Q': "alias q",
    'Escape': "alias q",
    '?': "config dock_helptext on",

    // Scrolling
    'ArrowDown': 'scroll helptext_panel vertical 25',
    'ArrowUp': 'scroll helptext_panel vertical -25',
    'j': 'alias ArrowDown',
    'k': 'alias ArrowUp',
    'ArrowLeft': 'cancel',  // 'cancel' here means don't hide the help text
    'ArrowRight': 'cancel',
    'PageDown': 'scroll helptext_panel vertical 95',
    'PageUp': 'scroll helptext_panel vertical -95',
    ' ': 'alias PageDown',
    'Ctrl+ ': 'alias PageUp',
    'Shift+ ': 'alias PageUp',
    'J': 'alias PageDown',
    'K': 'alias PageUp',
    'Home': 'scroll helptext_panel vertical top',
    'End': 'scroll helptext_panel vertical bottom',
    '<': 'alias Home',  // undocumented
    '>': 'alias End',  // undocumented

    // Independent zoom factor for User Guide
    '+': "config helptext_zoom_factor increase",
    '-': "config helptext_zoom_factor decrease",
    '0': "config helptext_zoom_factor reset",

    '[delegate]': "_help_jump",  // jump directly to prefix key help section
    '[default]': "toggle_popup help",  // never actually invoked
  },

  // Quick navigation to each User Guide section.
  // While the User Guide popup is visible, these can be used without
  // a prefix key.  When the User Guide is docked, they can be used with
  // the [Tab][?] prefix.
  _help_jump: {
    '&': "scroll_to help_insert_script",
    '%': "scroll_to help_insert_blackboard",
    '@': "scroll_to help_insert_calligraphic",
    '*': "scroll_to help_coefficient",
    "\\": "scroll_to help_algebraic_entry",
    "\"": "scroll_to help_text_entry",
    'Backspace': "scroll_to help_prefix_keys",
    "Shift+Enter": "scroll_to help_edit_text",
    'Tab': "scroll_to help_stack",
    "'": "scroll_to help_symbols",
    '.': "scroll_to help_decorations",
    ',': "scroll_to help_infix",
    '=': "scroll_to help_relational",
    '/': "scroll_to help_operators",
    'd': "scroll_to help_derivatives",
    'D': "alias d",
    'v': "alias d",
    'i': "scroll_to help_integrals",
    'm': "scroll_to help_limits",
    'f': "scroll_to help_named_operators",
    ')': "scroll_to help_delimiters",
    '(': "alias )",
    '[': "alias )",
    '{': "alias )",
    '|': "scroll_to help_arrays",
    '~': "scroll_to help_tensors",
    '_': "scroll_to help_dissect",
    '#': "scroll_to help_sympy",
    ':': "scroll_to help_greek",
    ';': "alias :",
    '$': "scroll_to help_configuration",
    'c': "scroll_to help_control_keys",
    'x': "scroll_to help_examples",
  },

  // [Tab] prefix: stack/misc operations
  stack: {
    '[digit]': "prefix_argument",
    '*': "prefix_argument",
    'a': "swap",
    'c': "copy_to_clipboard",
    'd': "pop",
    'f': "toggle_popup files",
    'j': "extract_from_document",
    'J': "extract_from_document preserve",
    'k': "pop_to_document",
    'K': "pop_to_document preserve",
    'l': "recenter_document 50",
    'n': "nip",
    'o': "over",
    'p': "keep",
    'r': "rot",
    's': "save_file",
    't': "tuck",
    'u': "unrot",
    'v': "paste_from_clipboard",
    'V': "paste_from_prompt",
    'w': "push_floating_item",
    'W': "pop_floating_item",
    'x': "clear stack",
    'X': "clear all",
    'y': "redo",
    'z': "undo",
    'Tab': "dup",
    'Enter': "alias Tab",
    // 'Shift+Enter': "edit_item",
    'Backspace': "pop",
    'Shift+Backspace': "nip",
    '=': "push_separator;pop_to_document",
    '!': "export_document_as_text",
    '@': "export_stack_items_as_text",
    '$': "extract_latex_source",
    '?': "mode user_guide_jump",
    'ArrowRight': "scroll document_panel horizontal 75",
    'ArrowLeft': "scroll document_panel horizontal -75",
    // Having up/down aliased here allows using prefix argument to control the scroll/shift amount.
    'ArrowUp': "alias base ArrowUp",
    'ArrowDown': "alias base ArrowDown",
    'Shift+ArrowUp': "alias base Shift+ArrowUp",
    'Shift+ArrowDown': "alias base Shift+ArrowDown",
  },

  // [Tab][?] prefix: jump to User Guide sections while docked
  user_guide_jump: {
    '[delegate]': "_help_jump",
    // Undocumented: allow changing user guide font size while docked
    // (luckily these don't conflict with the prefix keys).
    '+': "config helptext_zoom_factor increase",
    '-': "config helptext_zoom_factor decrease",
    '0': "config helptext_zoom_factor reset",
  },

  // [$] prefix: configuration
  config: {
    '[digit]': "prefix_argument",
    '*': "prefix_argument",
    'ArrowLeft': "config stack_side left",
    'ArrowRight': "config stack_side right",
    'ArrowUp': "config stack_side top",
    'ArrowDown': "config stack_side bottom",
    'a': "config math_align stack",
    'A': "config math_align document",
    'D': "config debug_mode toggle",  // undocumented
    'E': "config eink_mode",
    'f': "fullscreen on",
    'F': "fullscreen off",
    'g': "config outline_stack_items toggle",
    'G': "config outline_document_items toggle",
    'i': "config inline_math toggle",
    'I': "config mode_indicator toggle",
    'M': "config hide_mouse_cursor toggle",
    'R': "config reset_layout",
    's': "config stack_split",
    'S': "config sepia",
    'V': "config inverse_video",
    'z': "config zoom_factor increase",
    '+': "alias z",
    'Z': "config zoom_factor decrease",
    '-': "alias Z",
    '_': "alias Z",  // undocumented
    '!': "config reload_page",
    '(': "config autoparenthesize on",
    ')': "config autoparenthesize off",
    '~': "debug",  // debugging command hook: calls do_debug() (undocumented)
    '$': "push \\$",  // undocumented
  },

  // Delegate (shared) keymap for the text_entry modes' editor commands.
  _editor_commands: {
    'Escape': "cancel_text_entry",
    'Ctrl+z': "alias Escape",
    'Backspace': "text_entry_backspace backspace",
    'Shift+Backspace': "alias Backspace",
    'Delete': "text_entry_backspace delete",
    'ArrowLeft': "text_entry_move_cursor left",
    'ArrowRight': "text_entry_move_cursor right",
    'Home': "text_entry_move_cursor begin",
    'End': "text_entry_move_cursor end",

    // NOTE: Ctrl editor commands here are undocumented
    'Ctrl+a': "alias Home",
    'Ctrl+ArrowLeft': "alias Home",
    'Ctrl+d': "alias Delete",
    'Ctrl+e': "alias End",
    'Ctrl+ArrowRight': "alias End",
    'Ctrl+f': "alias ArrowRight",
    'Ctrl+b': "alias ArrowLeft",

    '[default]': "append_text_entry",
  },

  // ["] prefix: text entry
  text_entry: {
    'Enter': "finish_text_entry text",
    'Shift+Enter': "finish_text_entry heading",
    '[delegate]': "_editor_commands",
  },

  // [\] prefix: algebraic entry
  algebraic_entry: {
    'Enter': "finish_text_entry algebraic",
    'Shift+Enter': "finish_text_entry roman_text",
    'Tab': "finish_text_entry operatorname",
    '[delegate]': "_editor_commands",
  },

  // [\][\] prefix: latex command
  latex_entry: {
    'Enter': "finish_text_entry latex",
    'Shift+Enter': "finish_text_entry latex_unary",
    'Delete': "text_entry_backspace delete algebraic_entry",
    'Backspace': "text_entry_backspace backspace algebraic_entry",
    ',': "finish_text_entry latex_infix",
    '[delegate]': "_editor_commands",
  },

  // [\][%] prefix: mhchem entry (chemical formula or physical unit)
  chemical_entry: {
    'Enter': "finish_text_entry mhchem_formula",
    'Shift+Enter': "finish_text_entry mhchem_unit",
    'Delete': "text_entry_backspace delete algebraic_entry",
    'Backspace': "text_entry_backspace backspace algebraic_entry",
    '[delegate]': "_editor_commands",
  },

  // [,]['] prefix: custom conjunction
  conjunction_entry: {
    'Enter': "finish_text_entry conjunction",
    'Shift+Enter': "finish_text_entry bold_conjunction",
    '[delegate]': "_editor_commands",
  },

  // [/][;] prefix: equation tag
  tag_entry: {
    'Enter': "finish_text_entry tag",
    'Shift+Enter': "finish_text_entry tag_with_parentheses",
    '[delegate]': "_editor_commands",
  },

  // [/][:] prefix: text label
  label_entry: {
    'Enter': "finish_text_entry label",
    'Shift+Enter': "finish_text_entry bold_label",
    '[delegate]': "_editor_commands",
  },

  // [)] prefix: special delimiters
  delimiters: {
    'a': "alias <",  // [a]ngle
    'A': "alias <",  // (undocumented)
    'b': "delimiters \\langle \\vert",  // <x| Dirac bra
    'c': "delimiters \\lceil \\rceil",
    'd': "push \\llbracket;swap;concat false;push \\rrbracket;concat false",  // NOTE: non flex size due to KaTeX limitation
    'f': "delimiters \\lfloor \\rfloor",
    'F': "toggle_fixed_size_delimiters",
    'g': "delimiters \\lgroup \\rgroup",
    'k': "delimiters \\vert \\rangle",  // |x> Dirac ket
    'l': "mode modify_left",
    'L': "alias l",
    'm': "delimiters \\lmoustache \\rmoustache",
    'n': "delimiters \\lVert \\rVert",  // [n]orm
    'N': "alias n",
    'o': "delimiters ( ]",  // half-closed interval
    'O': "delimiters [ )",
    'r': "mode modify_right",
    'R': "alias r",
    'w': "delimiters . \\vert",  // [w]here - [|][|] does the same thing
    'W': "alias w",
    'x': "remove_delimiters",
    'X': "alias x",
    '|': "delimiters \\vert \\vert",
    '<': "delimiters \\langle \\rangle",
    '(': "delimiters ( .",
    ')': "delimiters . )",
    '[': "delimiters [ .",
    ']': "delimiters . ]",
    '{': "delimiters \\{ .",
    '}': "delimiters . \\}",
    '.': "delimiters . .",
    ' ': "alias .",
  },

  // [)][l] prefix: change left delimiter type
  modify_left: {
    'c': "modify_delimiter \\lceil left",
    'C': "modify_delimiter \\rceil left",
    'f': "modify_delimiter \\lfloor left",
    'F': "modify_delimiter \\rfloor left",
    'g': "modify_delimiter \\lgroup left",
    'G': "modify_delimiter \\rgroup left",
    'm': "modify_delimiter \\lmoustache left",
    'M': "modify_delimiter \\rmoustache left",
    'n': "modify_delimiter \\Vert left",
    '<': "modify_delimiter \\langle left",
    '>': "modify_delimiter \\rangle left",
    '(': "modify_delimiter ( left",
    ')': "modify_delimiter ) left",
    '[': "modify_delimiter [ left",
    ']': "modify_delimiter ] left",
    '{': "modify_delimiter \\{ left",
    '}': "modify_delimiter \\} left",
    '.': "modify_delimiter . left",
    ' ': "modify_delimiter . left",
    '/': "modify_delimiter / left",
    "\\": "modify_delimiter \\backslash left",
    '|': "modify_delimiter \\vert left",
  },

  // [)][r] prefix: change left delimiter type
  modify_right: {
    'c': "modify_delimiter \\lceil right",
    'C': "modify_delimiter \\rceil right",
    'f': "modify_delimiter \\lfloor right",
    'F': "modify_delimiter \\rfloor right",
    'g': "modify_delimiter \\lgroup right",
    'G': "modify_delimiter \\rgroup right",
    'm': "modify_delimiter \\lmoustache right",
    'M': "modify_delimiter \\rmoustache right",
    'n': "modify_delimiter \\Vert right",
    '<': "modify_delimiter \\langle right",
    '>': "modify_delimiter \\rangle right",
    '(': "modify_delimiter ( right",
    ')': "modify_delimiter ) right",
    '[': "modify_delimiter [ right",
    ']': "modify_delimiter ] right",
    '{': "modify_delimiter \\{ right",
    '}': "modify_delimiter \\} right",
    '.': "modify_delimiter . right",
    ' ': "modify_delimiter . right",
    '/': "modify_delimiter / right",
    "\\": "modify_delimiter \\backslash right",
    '|': "modify_delimiter \\vert right",
  },

  // [/] prefix: assorted functions/operators
  operator: {
    '0': "autoparenthesize;integer 0;parenthesize;function_call",  // f -> f(0)
    '1': "integer 1;swap;fraction",
    "\\": "alias 1",
    '2': "mode squared",
    'a': "fraction",
    'b': "operator binom 2",
    'c': "named_function cos",
    'C': "named_function csc",
    'd': "mode derivative",
    'D': "mode derivative_alt",
    'e': "push e;typeface roman;swap;superscript",  // e^x
    'E': "named_function exp",
    'f': "mode named_operator",
    // 'g' unused
    'h': "mode hyperbolic",
    'i': "mode integral",
    'j': "push i;swap;concat;push e;typeface roman;swap;superscript",  // e^ix
    'J': "push i;negate;swap;concat;push e;typeface roman;swap;superscript",  // e^(-ix)
    'k': "infix \\,\\vert\\,;autoparenthesize 2;parenthesize;function_call",  // f x y -> f(x|y)
    // 'K': "unrot;infix ,;swap;infix \\,\\vert\\,;autoparenthesize 2;parenthesize;function_call",  // f x y z -> f(x,y|z)
    'l': "push \\lim;swap;subscript",  // lim_{x}
    'L': "infix \\to;push \\lim;swap;subscript",  // lim_{y \to x}
    'm': "mode limits",
    'n': "named_function ln",
    'N': "named_function log",
    'o': "autoparenthesize 2;parenthesize;function_call",  // f x -> f(x)  "[o]f"
    'O': "overunderset overset",
    'ArrowUp': "alias O",
    'p': "parenthesize;push P;typeface blackboard;swap;function_call",  // P(X) (probability)
    'P': "infix \\,\\vert\\,;parenthesize;push P;typeface blackboard;swap;function_call",  // P(x|y)
    'q': "operator sqrt",
    'Q': "operator sqrt[3]",
    'r': "infix ,;autoparenthesize 2;parenthesize;function_call",  // f x y -> f(x,y)
    'R': "infix ,;infix ,;autoparenthesize 2;parenthesize;function_call",  // f x y z -> f(x,y,z)
    's': "named_function sin",
    'S': "named_function sec",
    't': "named_function tan",
    'T': "named_function cot",
    'u': "increment 1",
    'U': "overunderset underset",
    'ArrowDown': "alias U",
    'v': "mode variational",
    'V': "parenthesize [ ];push Var;typeface roman;swap;function_call",  // Var[x]
    'w': "swap_pieces",
    'x': "parenthesize [ ];push E;typeface blackboard;swap;function_call",  // E[x] (expectation)
    'X': "infix \\,\\vert\\,;parenthesize [ ];push E;typeface blackboard;swap;function_call",  // E[y|x]
    'y': "push E;typeface blackboard;swap;subscript;swap;parenthesize [ ];function_call",  // E_x[y] (with subscript)
    'Y': "push E;typeface blackboard;swap;subscript;unrot;infix \\,\\vert\\,;parenthesize [ ];function_call",  // E_x[z|y]
    'z': "dissolve",
    ' ': "swap;concat",
    ':': "start_text_entry label_entry",
    ';': "start_text_entry tag_entry",
    ',': "infix_linebreak",
    '/': "fraction",
    '[': "swap;autoparenthesize;swap;parenthesize [ ];function_call",  // f x -> f[x]
    ']': "swap;autoparenthesize;swap;parenthesize \\{ \\};function_call",  // f x -> f{x}
    '{': "swap;operator overbrace;swap;superscript",
    '}': "swap;operator underbrace;swap;subscript",
    '<': "extract_side left",
    '>': "extract_side right",
    '!': "negate_comparison",
    '-': "mode inverse",
    '=': "unrot;infix =;push \\sum;swap;subscript;swap;superscript",
    '+': "infix \\ge;push \\sum;swap;subscript",
    '|': "infix =;swap;delimiters . \\vert;swap;subscript",  // x|_{y=z} ('where')
    '^': "integer 10;swap;superscript;infix \\cdot",  // scientific notation: 1.23 \cdot 10^-19
    "'": "substitute_placeholder",
    "\"": "toggle_is_heading",
    '%': "substitute",  // % is from Emacs' Esc-% search and replace command
    'Enter': "unrot;subscript;swap;superscript",  // apply superscript and subscript at once
  },

  // [/][f] prefix
  named_operator: {
    // NOTE: Only some commands autoparenthesize, depending on the
    // traditional mathematical notation of the operator.
    'a': "named_function arg",
    'c': "parenthesize [ ];push Cov;typeface roman;swap;function_call",  // Cov[x]
    'C': "infix ,;parenthesize [ ];push Cov;typeface roman;swap;function_call",  // Cov[x,y]
    'd': "named_function det",
    'D': "named_function dim",
    'e': "parenthesize;push erf;swap;operator operatorname 2",
    'E': "parenthesize;push erfc;swap;operator operatorname 2",
    'f': "operator inf",
    'F': "operator liminf",
    'g': "infix ,;parenthesize;operator gcd",  // NOTE: no lcm(x,y) currently
    'G': "named_function deg",
    'h': "named_function hom",
    'i': "parenthesize_argument;push Im;swap;operator operatorname 2",  // Im(x)
    'j': "push i;swap;concat;parenthesize [ ];named_function exp",
    'J': "push i;negate;swap;concat;parenthesize [ ];named_function exp",
    'k': "named_function ker",
    'l': "operator lim",
    'm': "named_function min",
    'M': "operator argmin",
    'n': "parenthesize;push sgn;swap;operator operatorname 2",
    'p': "named_function Pr",
    'P': "infix ,;named_function Pr",  // Pr(x,y)
    'r': "parenthesize_argument;push Re;swap;operator operatorname 2",  // Re(x)
    's': "operator sup",  // TODO: "named_function sup" (?)
    'S': "operator limsup",
    't': "parenthesize_argument;push Tr;swap;operator operatorname 2",
    'v': "parenthesize [ ];push Var;typeface roman;swap;function_call",  // Var[x]
    'V': "infix ,;parenthesize [ ];push Var;typeface roman;swap;function_call",  // Var[x,y]
    'x': "named_function max",
    'X': "operator argmax",
  },

  // [/][h] prefix: hyperbolic trig functions
  // TODO: maybe make a more general way of doing these
  hyperbolic: {
    's': "named_function sinh",
    'S': "named_function sech",
    'c': "named_function cosh",
    'C': "named_function csch",
    't': "named_function tanh",
    'T': "named_function coth",
    '2': "mode squared_hyperbolic",
    '-': "mode inverse_hyperbolic",
  },
  // [/][-] prefix
  inverse: {
    'u': "increment -1",  // special case: [/][-][u]: decrement
    '-': "alias u",  // (undocumented)
    '1': "alias u",  // (undocumented)
    'j': "alias operator J",  // e^(-ix) alias, undocumented
    'J': "alias operator j",  // e^(ix) alias, undocumented
    's': "named_function sin -1",
    'S': "named_function sec -1",
    'c': "named_function cos -1",
    'C': "named_function csc -1",
    't': "named_function tan -1",
    'T': "named_function cot -1",
    'h': "mode inverse_hyperbolic",
    '2': "mode squared",
  },
  // [/][-][h] or [/][h][-] prefix
  inverse_hyperbolic: {
    's': "named_function sinh -1",
    'S': "named_function sech -1",
    'c': "named_function cosh -1",
    'C': "named_function csch -1",
    't': "named_function tanh -1",
    'T': "named_function coth -1",
    '2': "mode squared_hyperbolic",
  },
  // [/][2] prefix
  squared: {
    // NOTE: [/][2][V] (covariance) is kind of a special case
    'V': "infix ,;parenthesize [ ];push Cov;typeface roman;swap;function_call",  // Cov[x,y]
    's': "named_function sin 2",
    'S': "named_function sec 2",
    'c': "named_function cos 2",
    'C': "named_function csc 2",
    't': "named_function tan 2",
    'T': "named_function cot 2",
    'n': "named_function lg",  // [n][N] are special cases for base-2 log
    'N': "named_function log _2",
    'h': "mode squared_hyperbolic",
    '-': "mode inverse",
    'u': "increment 2",  // undocumented
    'j': "integer 2;push i;concat;swap;concat;push e;typeface roman;swap;superscript",  // e^(2ix), undocumented
    'J': "integer -2;push i;concat;swap;concat;push e;typeface roman;swap;superscript",  // e^(-2ix), undocumented
  },
  // [/][2][h] or [/][h][2] prefix
  squared_hyperbolic: {
    's': "named_function sinh 2",
    'S': "named_function sech 2",
    'c': "named_function cosh 2",
    'C': "named_function csch 2",
    't': "named_function tanh 2",
    'T': "named_function coth 2",
    '-': "mode inverse_hyperbolic",
  },

  // [/][i] prefix - create integral sign with common limits
  integral: {
    'r': "push \\int;push \\infty;negate;subscript;push \\infty;superscript",  // -inf..inf : [r]eals
    'R': "push \\int;push R;typeface calligraphic;subscript",  // reals alternative notation
    'n': "push \\int;push \\infty;negate;subscript;integer 0;superscript",  // -inf..0 : [n]egative 
    'p': "push \\int;integer 0;subscript;push \\infty;superscript",  // 0..inf : [p]ositive
    'u': "push \\int;integer 0;subscript;integer 1;superscript",  // 0..1 : [u]nit
    'U': "push \\int;integer -1;subscript;integer 1;superscript",  // -1..1 : symmetric [U]nit
    't': "push \\int;integer 0;subscript;integer 2;push \\pi;concat;superscript",  // 0..2pi : [t]rigonometric
    'T': "push \\int;push \\pi;negate;subscript;push \\pi;superscript",  // -pi..pi : symmetric [T]rigonometric
    'P': "push \\int;integer 0;subscript;push \\pi;superscript",  // 0..pi
    // [l]imits: lower upper => \int_{lower}^{upper}
    'l': "push \\int;swap;superscript;swap;subscript",
    // f x => \int f dx (indefinite integral)
    'i': "build_differential_form normal 1;concat;push \\int;swap;concat",
    // lower upper integrand variable => full definite integral
    'd': "build_differential_form normal 1;concat;unrot;push \\int;swap;superscript;swap;subscript;swap;concat",
    // f x \int => \int f\,dx
    'a': "unrot;build_differential_form normal 1;concat;concat",
    // \int f x => \int f\,dx
    ' ': "build_differential_form normal 1;concat;concat",

    // Ctrl aliases, as in 'derivative' mode.
    'Ctrl+r': "alias r",
    'Ctrl+R': "alias R",
    'Ctrl+n': "alias n",
    'Ctrl+p': "alias p",
    'Ctrl+u': "alias u",
    'Ctrl+U': "alias U",
    'Ctrl+t': "alias t",
    'Ctrl+T': "alias T",
    'Ctrl+P': "alias P",
    'Ctrl+l': "alias l",
    'Ctrl+i': "alias i",
    'Ctrl+d': "alias d",
    'Ctrl+a': "alias a",
    'Ctrl+ ': "build_differential_form normal 1;concat;concat",  // can't use alias for space
  },

  // [/][m] prefix: add li[m]its to an existing expression;
  // these are analogous to the [/][i] integral mode commands but
  // do not create the integral sign.
  limits: {
    'r': "push \\infty;negate;subscript;push \\infty;superscript",
    'R': "push R;typeface calligraphic;subscript",
    'n': "push \\infty;negate;subscript;integer 0;superscript",
    'p': "integer 0;subscript;push \\infty;superscript",
    'u': "integer 0;subscript;integer 1;superscript",
    'U': "integer -1;subscript;integer 1;superscript",
    't': "integer 0;subscript;integer 2;push \\pi;concat;superscript",
    'T': "push \\pi;negate;subscript;push \\pi;superscript",
    'P': "integer 0;subscript;push \\pi;superscript",
    // 'l': "unrot;subscript;swap;superscript",
    // 'm': "alias l",  // undocumented
  },

  // [/][d] prefix: derivative operations
  derivative: {
    '[digit]': "prefix_argument",
    '*': "prefix_argument",

    // These commands can use a prefix argument to specify the differential order:
    'x': "build_derivative normal true",  // d/dx
    'y': "build_derivative normal false",  // dy/dx
    'd': "build_differential normal",  // dx
    't': "build_differential total",  // Dx
    'T': "build_differential total take_subscript", // D_y x
    'f': "build_differential_form normal",  // dx ^ dy
    'p': "build_derivative partial true",  // p/px (\partial)
    'q': "build_derivative partial false",  // py/px
    'j': "build_differential partial",  // \partial x
    'J': "build_differential partial take_subscript",  // \partial_y x
    'i': "build_differential normal;concat",  // y dx (concatenate to integral form)
    ' ': "alias i",
    // mixed partial: \partial^2 / \partial x\,\partial y
    'm': "push \\partial;swap;concat;push \\partial;rot;concat;swap;push \\,;swap;concat;concat;push \\partial;integer 2;superscript;swap;fraction",
    // mixed partial with expr: \partial^2 z / \partial x\,\partial y
    'M': "push \\partial;swap;concat;push \\partial;rot;concat;swap;push \\,;swap;concat;concat;swap;push \\partial;integer 2;superscript;swap;concat;swap;fraction",
    // gradient
    'g': "push \\nabla;swap;concat",
    // gradient with respect to x
    'G': "push \\nabla;swap;subscript;swap;concat",
    // divergence
    '.': "autoparenthesize;push \\nabla;swap;infix \\cdot",
    // directional derivative operator
    '>': "autoparenthesize;push \\nabla;infix \\cdot",
    // curl
    'c': "autoparenthesize;push \\nabla;swap;infix \\times",
    // curl pullback
    'C': "autoparenthesize;push \\nabla;infix \\times",
    // Laplacian
    'l': "autoparenthesize;push \\nabla;integer 2;superscript;swap;concat",
    // Delta-x
    'n': "autoparenthesize;push \\Delta;swap;concat",  // i[n]crement (?)
    // x y -> dx/y
    '/': "swap;build_differential normal;swap;fraction",

    // Ctrl aliases for all the subcommands; this makes it possible to
    // use e.g. [Ctrl+d][Ctrl+y] instead of [/][d][y].
    'Ctrl+[digit]': "prefix_argument",
    'Ctrl+x': "alias x",
    'Ctrl+y': "alias y",
    'Ctrl+d': "alias d",
    'Ctrl+t': "alias t",
    'Ctrl+T': "alias T",
    'Ctrl+f': "alias f",
    'Ctrl+p': "alias p",
    'Ctrl+q': "alias q",
    'Ctrl+j': "alias j",
    'Ctrl+J': "alias J",
    'Ctrl+i': "alias i",
    'Ctrl+ ': "alias i",
    'Ctrl+m': "alias m",
    'Ctrl+M': "alias M",
    'Ctrl+g': "alias g",
    'Ctrl+G': "alias G",
    'Ctrl+.': "alias .",
    'Ctrl+>': "alias >",
    'Ctrl+c': "alias c",
    'Ctrl+C': "alias C",
    'Ctrl+l': "alias l",
    'Ctrl+n': "alias n",
    'Ctrl+/': "alias /",
  },

  // [/][D] prefix: derivative operations, but using roman-font 'd'
  derivative_alt: {
    '[digit]': "prefix_argument",
    '*': "prefix_argument",
    'x': "build_derivative roman true",  // d/dx
    'y': "build_derivative roman false",  // dy/dx
    'd': "build_differential roman",  // dx
    't': "build_differential roman_total",  // Dx
    'T': "build_differential roman_total take_subscript", // D_y x
    'f': "build_differential_form roman",  // dx ^ dy
    'i': "build_differential roman;concat",  // y dx (concatenate to integral form)
    ' ': "alias i",
    '/': "swap;build_differential_form roman 1;swap;fraction",

    // Ctrl aliases, same as with normal 'derivative' mode.
    'Ctrl+[digit]': "prefix_argument",
    'Ctrl+x': "alias x",
    'Ctrl+y': "alias y",
    'Ctrl+d': "alias d",
    'Ctrl+t': "alias t",
    'Ctrl+T': "alias T",
    'Ctrl+f': "alias f",
    'Ctrl+i': "alias i",
    'Ctrl+ ': "alias i",

    '[delegate]': "derivative",
  },

  // [/][v] prefix: functional derivatives (variational calculus)
  // (same as [/][d] commands but \partial -> \delta)
  variational: {
    '[digit]': "prefix_argument",
    '*': "prefix_argument",
    'p': "build_derivative delta true",  // p/px
    'q': "build_derivative delta false",  // py/px
    'j': "build_differential delta",  // \partial x
    'J': "build_differential delta take_subscript",  // \partial_y x
    'f': "build_differential_form delta",  // dx ^ dy
    'i': "build_differential delta;concat",  // y dx
    ' ': "alias i",
    'm': "push \\delta;swap;concat;push \\delta;rot;concat;swap;push \\,;swap;concat;concat;push \\delta;integer 2;superscript;swap;fraction",
    'M': "push \\delta;swap;concat;push \\delta;rot;concat;swap;push \\,;swap;concat;concat;swap;push \\delta;integer 2;superscript;swap;concat;swap;fraction",
    '/': "swap;build_differential_form delta 1;swap;fraction",

    // Additional aliases for dy/dx style commands (total derivatives);
    // these will be treated as synonyms for the corresponding \partial commands.
    'x': "alias p",
    'y': "alias q",
    'd': "alias j",
    
    // Ctrl aliases, same as with normal 'derivative' mode.
    'Ctrl+[digit]': "prefix_argument",
    'Ctrl+p': "alias p",
    'Ctrl+q': "alias q",
    'Ctrl+j': "alias j",
    'Ctrl+J': "alias J",
    'Ctrl+f': "alias f",
    'Ctrl+i': "alias i",
    'Ctrl+ ': "alias i",
    'Ctrl+m': "alias m",
    'Ctrl+M': "alias M",
    'Ctrl+/': "alias /",
    'Ctrl+x': "alias x",
    'Ctrl+y': "alias y",
    'Ctrl+d': "alias d",

    '[delegate]': "derivative",
  },

  // [*] prefix: premultiply by a coefficient
  // (These aren't really that useful, may be removed at some point.)
  coefficient: {
    '/': "mode fraction_coefficient",
    "\\": "mode infix_fraction_coefficient",
    '-': "mode negative_coefficient",
    '*': "push *",  // undocumented (literal *)
    '[digit]': "push_last_keypress;swap;concat",
    'i': "push i;swap;concat",
    'p': "push \\pi;swap;concat",
    't': "integer 2;push \\pi;concat;swap;concat",
  },
  // [*][-] prefix: premultiply by -n
  negative_coefficient: {
    '/': "mode negative_fraction_coefficient",
    "\\": "mode negative_infix_fraction_coefficient",
    '-': "mode coefficient",
    '*': "mode coefficient",  // ??
    '[digit]': "push_last_keypress;negate;swap;concat",
    'i': "push i;negate;swap;concat",
    'p': "push \\pi;negate;swap;concat",
    't': "integer -2;push \\pi;concat;swap;concat",
  },
  // [*][/] prefix (x => x/5, etc.)
  fraction_coefficient: {
    '/': "mode coefficient",
    "\\": "mode infix_fraction_coefficient",
    '-': "mode negative_fraction_coefficient",
    '*': "mode coefficient",
    '[digit]': "push_last_keypress;fraction",
    'i': "push i;fraction",
    'p': "push \\pi;fraction",
    't': "integer 2;push \\pi;concat;fraction",
  },
  // [*][-][/] or [*][/][-] prefix (x => -x/5, etc.)
  negative_fraction_coefficient: {
    '/': "mode negative_coefficient",
    "\\": "mode negative_infix_fraction_coefficient",
    '-': "mode fraction_coefficient",
    '*': "mode negative_coefficient",
    '[digit]': "push_last_keypress;fraction;negate",
    'i': "push i;fraction;negate",
    'p': "push \\pi;fraction;negate",
    't': "integer 2;push \\pi;concat;fraction;negate",
  },
  // [*][\] prefix: (x => x/5, inline (infix) fraction)
  infix_fraction_coefficient: {
    '/': "mode fraction_coefficient",
    "\\": "mode fraction_coefficient",
    '-': "mode negative_infix_fraction_coefficient",
    '*': "mode coefficient",
    '[digit]': "autoparenthesize;push_last_keypress;infix /",
    'i': "autoparenthesize;push i;infix /",
    'p': "autoparenthesize;push \\pi;infix /",
    't': "autoparenthesize;integer 2;push \\pi;concat;infix /",
  },
  // [*][-][\] or [*][\][-] prefix: (x => -x/5, inline)
  negative_infix_fraction_coefficient: {
    '/': "mode negative_fraction_coefficient",
    "\\": "mode negative_fraction_coefficient",
    '-': "mode infix_fraction_coefficient",
    '*': "mode negative_coefficient",
    '[digit]': "autoparenthesize;push_last_keypress;infix /;negate",
    'i': "autoparenthesize;push i;infix /;negate",
    'p': "autoparenthesize;push \\pi;infix /;negate",
    't': "autoparenthesize;integer 2;push \\pi;concat;infix /;negate",
  },

  // [,] prefix: combine two objects with an infix operation
  infix: {
    '[digit]': "prefix_argument",  // NOTE: '*' can't be used because it's also an infix operator
    'a': "apply_infix",
    'b': "multi_infix \\bullet",
    'c': "multi_infix \\cap",
    'C': "multi_infix \\circledcirc",
    'd': "pass;swap;push \\dagger;superscript false;swap;concat",  // 'pass' drops the prefix argument if any
    'D': "multi_infix \\oplus",  // [D]irect sum
    'e': "multi_infix ,\\dots,",
    'f': "conjunction if",
    'F': "conjunction iff",
    'i': "multi_infix \\,\\vert\\,;delimiters \\langle \\rangle",  // <x | y>
    'j': "multi_infix \\Join",
    'k': "multi_infix \\,\\vert\\,",  // x | y  ([k]onditional)
    '|': "alias k",
    'l': "multi_infix \\parallel",
    'm': "conjunction mod enspace",
    'M': "multi_infix \\mp",
    'n': "conjunction when",
    'o': "multi_infix \\circ",
    'O': "multi_infix \\odot",
    'p': "multi_infix \\perp",
    'P': "multi_infix \\pm",
    'q': "conjunction and",
    'Q': "conjunction or",
    'r': "conjunction for",
    's': "push \\,;swap;concat false;concat false",
    ' ': "alias s",
    'S': "multi_infix \\circledast",
    't': "multi_infix \\to",
    'T': "multi_infix \\longrightarrow",
    'u': "multi_infix \\cup",
    'v': "multi_infix \\vee",
    'V': "multi_infix \\veebar",
    'w': "multi_infix \\wedge",
    'W': "multi_infix \\barwedge",
    'x': "multi_infix \\times autoparenthesize",
    'X': "multi_infix \\otimes",
    '=': "multi_infix \\Rightarrow",
    '+': "multi_infix \\Longrightarrow",
    '-': "multi_infix \\ominus",
    '.': "multi_infix \\cdot autoparenthesize",
    ',': "multi_infix ,",
    '(': "multi_infix ,;delimiters ( )",
    '<': "multi_infix ,;delimiters \\langle \\rangle",
    '[': "multi_infix ,;delimiters [ ]",
    '{': "multi_infix ,;delimiters \\{ \\}",
    '>': "multi_infix \\cdots",
    '*': "multi_infix * autoparenthesize",
    '^': "multi_infix \\star autoparenthesize",
    ':': "multi_infix \\colon",
    ';': "multi_infix semicolon",
    '`': "pass;swap;autoparenthesize;push T;typeface roman;superscript false;swap;concat",  // xTy
    '~': "pass;push T;typeface roman;superscript false;concat",  // xyT
    '/': "multi_infix / autoparenthesize",
    "\\": "multi_infix \\backslash autoparenthesize",
    '%': "multi_infix \\div",
    'Tab': "multi_infix \\quad",
    '_': "multi_infix \\_",
    "'": "start_text_entry conjunction_entry",
  },

  // [=] prefix: relational operators
  // NOTE: since [=] doesn't trap digits for a prefix_argument,
  // these bindings don't use multi_infix, so items are only joined
  // in pairs with "relational" operators.
  relational: {
    '0': "integer 0;infix =",
    '1': "integer 1;infix =",
    '2': "mode variant_relational",
    'a': "infix \\approx",
    'c': "infix \\cong",  // =~ [c]ongruent
    'e': "infix \\leftrightarrow",
    'E': "infix \\longleftrightarrow",
    'f': "infix \\Leftrightarrow",
    'F': "infix \\Longleftrightarrow",
    'g': "infix >",
    'G': "infix \\gg",
    'i': "infix \\in",
    'I': "infix \\notin",
    'l': "infix <",
    'L': "infix \\ll",
    'm': "infix \\mapsto",
    'M': "infix \\longmapsto",
    'n': "infix \\ne",
    '!': "alias n",
    'o': "infix \\circeq",
    'p': "infix \\propto",
    'P': "infix \\simeq",
    'q': "infix =",
    '=': "alias q",
    'Q': "infix \\equiv",
    's': "infix \\subset",
    'S': "infix \\subseteq",
    'u': "infix \\supset",
    'U': "infix \\supseteq",
    ';': "infix \\coloncolon",
    ':': "infix \\coloneqq",
    '~': "infix \\sim",
    '.': "infix \\doteq",
    '^': "infix \\triangleq",
    '?': "push ?;push =;operator overset 2;apply_infix",
    '<': "infix \\le",
    '[': "alias <",
    '>': "infix \\ge",
    ']': "alias >",
    '{': "infix \\lll",
    '}': "infix \\ggg",
    '-': "infix \\vdash",
    '|': "infix \\vDash",
  },

  // [=][2] prefix
  variant_relational: {
    's': "infix \\sqsubset",
    'S': "infix \\sqsubseteq",
    'u': "infix \\sqsupset",
    'U': "infix \\sqsupseteq",
    'l': "infix \\prec",
    'g': "infix \\succ",
    'L': "infix \\leqslant",
    'G': "infix \\geqslant",
    '<': "infix \\preceq",
    '[': "alias <",
    '>': "infix \\succeq",
    ']': "alias >",
  },

  // ['] prefix: assorted standalone math symbols
  symbol: {
    '0': "push \\varnothing",
    '1': "integer -1",
    '2': "integer 1;integer 2;fraction",  // 1/2 (display)
    '3': "integer 1;integer 2;infix /",  // 1/2 (inline)
    '8': "push \\infty",
    'a': "push \\forall",
    'A': "push \\aleph",
    'b': "push \\bullet",
    'c': "push \\cdot",
    'C': "push \\bigcap",
    'd': "push \\partial",
    'D': "push \\bigoplus",
    'e': "push \\exists",
    'E': "push \\nexists",
    'h': "push \\hslash",
    'i': "push \\int",
    'I': "push \\iint",
    'l': "push \\ell",
    'M': "push \\mp",
    'n': "push \\ne",
    'o': "push \\circ",
    'O': "push \\bigodot",
    'p': "push \\prod",
    'P': "push \\pm",
    'q': "push =",
    'Q': "push \\bigsqcup",
    'r': "push \\square",
    'R': "push \\boxdot",
    's': "push \\sum",
    'S': "push \\S",
    't': "push \\therefore",
    'U': "push \\bigcup",
    'v': "push \\vee",
    'V': "push \\bigvee",
    'w': "push \\wedge",
    'W': "push \\bigwedge",
    'X': "push \\bigotimes",
    'y': "push \\oint",
    'Y': "push \\oiint",
    '.': "push \\dots",
    '>': "push \\cdots",
    '-': "push -",
    '+': "push +",
    '*': "push \\ast",
    '^': "push \\star",
    '|': "push |",
    '?': "push ?",
    '!': "push !",
    ',': "push ,",
    ';': "push semicolon",
    ':': "push :",
    '`': "push `",
    '~': "push \\sim",
    '/': "push /",
    "\\": "push \\backslash",
    '_': "push \\_",
    'ArrowUp': "push \\uparrow",
    'ArrowDown': "push \\downarrow",
    'ArrowLeft': "push \\leftarrow",
    'ArrowRight': "push \\rightarrow",
    '@': "push @",
    '#': "push \\#",
    '$': "push \\$",
    '%': "push \\%",
    '&': "push \\&",
    '=': "push_separator",
    "'": "push_placeholder",
    ' ': "push ",  // "blank", e.g. when you don't want something on one side of an infix
  },

  // [.] prefix: expression decorators (fonts, hats, etc)
  decoration: {
    '0': "integer 0;subscript",
    '1': "integer -1;superscript",
    '2': "integer 2;superscript",
    '3': "integer 3;superscript",
    '4': "integer 4;superscript",
    '8': "push \\infty;infix \\to",
    'A': "hat acute",
    'b': "typeface roman;make_bold",
    'B': "hat breve",
    'c': "autoparenthesize;push 1;swap;infix -",
    'd': "push \\dagger;superscript",
    'D': "push \\ddagger;superscript",
    'e': "html_class emphasized emphasized2",
    'f': "typeface fraktur",
    'g': "hat mathring",
    'G': "hat grave",
    'h': "hat hat",
    'H': "operator widehat",
    'i': "push +;subscript",
    'I': "push +;superscript",
    'j': "push -;subscript",
    'J': "push -;superscript",
    'k': "hat check",
    'K': "operator widecheck",
    'l': "push \\parallel;subscript",
    'm': "typeface typewriter",  // [m]onospace
    'M': "prefix \\mp",
    'n': "hat bar",
    'o': "operator overline",
    'p': "push \\perp;subscript",
    'P': "prefix \\pm",
    'q': "prefix =",
    'r': "typeface roman",
    's': "typeface sans_serif",
    'S': "typeface sans_serif_italic",
    't': "prefix \\to",
    'T': "prefix \\longrightarrow",
    'u': "typeface roman;make_bold;hat hat",  // unit vector
    'U': "operator utilde",
    'v': "hat vec",
    'V': "operator overrightharpoon",
    // w available (widehat?)
    'x': "operator boxed",
    'X': "operator sout",  // strikeout
    'Y': "operator widetilde",
    'z': "operator bcancel",
    '.': "hat dot",
    '>': "push .;concat",
    "\"": "hat ddot",
    ' ': "push \\,;concat",  // append thin space
    "'": "autoparenthesize;prime",
    ',': "push \\circ;superscript",  // degree marker
    '*': "push *;superscript",  // conjugation
    '^': "autoparenthesize;prefix \\star",  // Hodge star
    '=': "prefix \\Rightarrow",
    '-': "autoparenthesize;negate",
    '+': "autoparenthesize;prefix +",
    '`': "push T;typeface roman;superscript",  // transpose
    '~': "hat tilde",
    '/': "operator cancel",
    "\\": "autoparenthesize;push 1;swap;autoparenthesize;infix /",  // 1/x
    '(': "size smaller",
    ')': "size larger",
    '{': "operator overbrace",
    '}': "operator underbrace",
    '[': "operator overbracket",
    ']': "operator underbracket",
    '!': "parenthesize_argument;prefix \\neg",
    '_': "operator underline",
    'Tab': "push \\quad;swap;concat false",
  },

  // [|] prefix: array/matrix operations
  array: {
    '[digit]': "prefix_argument",
    '*': "prefix_argument",

    'k': "substack",  // TODO: remove, not very useful
    '|': "delimiters . \\vert",  // alias for [)][w]

    // Matrix manipulation:
    'E': "insert_matrix_ellipses",
    'h': "stack_arrays horizontal",
    'v': "stack_arrays vertical",
    'Enter': "alias v",
    's': "split_array",
    't': "mode change_matrix_type",
    'T': "transpose_matrix",
    'w': "start_swap_rows",
    'x': "matrix_build",

    // Alignment/case building:
    'a': "align aligned",
    'c': "align cases",
    'C': "align rcases",
    'f': "align cases_if",
    'F': "align rcases_if",
    'g': "align gathered",

    // List building:
    ',': "infix_list ,",  // x,y,z
    '.': "infix_list , \\dots",  // x,y,...,z
    '>': "infix_list ,;push \\dots;infix ,",  // x,y,z,...
    '<': "infix_list ,;push \\dots;swap;infix ,",  // ...,x,y,z
    ';': "infix_list semicolon",  // x;y;z
    '+': "infix_list +",  // x+y+z
    'p': "infix_list +;push \\cdots;infix +",  // x+y+z+...
    'P': "infix_list + \\cdots",  // x+y+...+z

    // Matrix row building:
    'm': "matrix_row matrix",
    ' ': "alias m",
    'd': "matrix_row vmatrix",
    'n': "matrix_row Vmatrix",
    '(': "matrix_row pmatrix",
    '[': "matrix_row bmatrix",
    '{': "matrix_row Bmatrix",
    '@': "matrix_row bmatrix 2;transpose_matrix",
    '#': "matrix_row bmatrix 3;transpose_matrix",
    '$': "matrix_row bmatrix 2;unrot;matrix_row bmatrix 2;swap;stack_arrays vertical",

    // Array row/column separators:
    ':': "array_separator column dashed",
    '!': "array_separator column solid",
    '_': "array_separator row dashed",
    '-': "array_separator row solid",
  },

  // [|][w]: swap array rows (see do_start_swap_rows())
  swap_rows: {
    '[digit]': "finish_swap_rows",
    '*': "finish_swap_rows",
  },

  build_matrix: {
    '[digit]': "prefix_argument",
    'm': "finish_build_matrix matrix",
    ' ': "alias m",
    'd': "finish_build_matrix vmatrix",
    'n': "finish_build_matrix Vmatrix",
    '(': "finish_build_matrix pmatrix",
    '[': "finish_build_matrix bmatrix",
    'Enter': "alias [",  // undocumented
    '{': "finish_build_matrix Bmatrix",
  },

  change_matrix_type: {
    'm': "change_matrix_type matrix",
    ' ': "alias m",
    'd': "change_matrix_type vmatrix",
    'n': "change_matrix_type Vmatrix",
    '(': "change_matrix_type pmatrix",
    '[': "change_matrix_type bmatrix",
    '{': "change_matrix_type Bmatrix",
  },

  // [~] prefix: tensor commands
  tensor: {
    '`': "add_tensor_index right upper",
    '^': "alias `",
    '_': "add_tensor_index right lower",
    'Enter': "alias _",
    'i': "add_tensor_index right both",
    ' ': "alias i",
    'l': "mode tensor(left)",
    '~': "alias l",
    'w': "swap_tensor_index_type",
    'c': "condense_tensor",
    '.': "push \\,\\cdots\\,;affix_tensor_index right",
    ',': "push ,;affix_tensor_index right",
  },

  // [~][l] prefix: tensor commands for left-side indices
  'tensor(left)': {
    '`': "add_tensor_index left upper",
    '^': "alias `",
    '_': "add_tensor_index left lower",
    'Enter': "alias _",
    'i': "add_tensor_index left both",
    ' ': "alias i",
    'l': "mode tensor",  // switch out of (left) mode
    '~': "alias l",
    'w': "swap_tensor_index_type",
    'c': "condense_tensor",
    '.': "push \\,\\cdots\\,;affix_tensor_index left",
    ',': "push ,;affix_tensor_index left",
  },

  // [_] prefix: dissect mode
  // NOTE: The duplicate keybindings here are for the user's convenience
  // (e.g., capitals so they don't have to release the Shift key).
  dissect: {
    '[default]': "cancel_dissect_mode",
    //'Enter': "finish_dissect_mode",
    'q': "cancel_dissect_mode",
    'Q': "alias q",
    'Escape': "alias q",
    'Ctrl+z': "alias q",  // NOTE: should have a do_dissect_undo()
    '_': "dissect_descend",
    'u': "dissect_ascend",
    'U': "alias u",
    '[': "dissect_move_selection left",
    '{': "alias [",
    ']': "dissect_move_selection right",
    '}': "alias ]",
    'x': "dissect_extract_selection",
    'X': "alias x",
    'd': "dissect_extract_selection trim",
    'D': "alias d",
    'ArrowUp': "alias u",
    'ArrowDown': "alias _",
    'ArrowLeft': "alias [",
    'ArrowRight': "alias ]",
    'Backspace': "alias d",
    "'": "alias x",
    'c': "dissect_copy_selection",
    'C': "alias c",
    'k': "dissect_copy_selection trim",
    'K': "alias k",
  },

  // [#] prefix: SymPy - work in progress
  symbolic: {
    '[digit]': "prefix_argument",
    '-': "mode inverse_symbolic",
    '#': "sympy S 1",  // sympify / evaluate
    '=': "sympy N 1",  // numerical evaluate
    '/': "sympy nsimplify 1",  // convert float to "fraction"
    // "\\": "rationalize",  // non-SymPy float-to-fraction
    '!': "sympy_terminate",
    '@': "export_stack_item_as_sympy",
    '?': "mode query",
    '|': "sympy .subs 3",
    'd': "sympy diff 1",
    'D': "sympy diff 2",
    'f': "sympy factor 1",
    'i': "sympy integrate 1",
    'I': "sympy integrate 2",
    'l': "mode linear_algebra",
    'm': "mode manipulate",
    'p': "mode special_polynomial",
    'q': "mode diffeq",
    's': "sympy simplify 1",
    't': "mode integral_transform",
    'v': "sympy solve 2",  // sol[v]e
    'x': "sympy expand 1",
    'y': "sympy_convert_series_arguments;sympy series 4",
  },

  // [#][-] prefix: "inverse" symbolic mode.
  // This is here so the user can enter either, for example,
  // [#][t][-][f] or [#][-][t][f] for an inverse Fourier transform.
  // We take the opportunity to define some natural "inverse" symbolic
  // operation pairs too like: factor <-> expand, integrate <-> differentiate.
  // (These are undocumented.)
  inverse_symbolic: {
    '-': "mode symbolic",
    't': "mode inverse_transform",
    'd': "alias symbolic i",  // diff <-> int
    'D': "alias symbolic I",
    'i': "alias symbolic d",
    'I': "alias symbolic D",
    'f': "alias symbolic x",  // factor <-> expand
    'x': "alias symbolic f",
    '=': "alias symbolic /",  // N <-> nsimplify
    '/': "alias symbolic =",
  },

  // [#][p] prefix: generate special polynomial (Legendre, etc)
  special_polynomial: {
    'p': "sympy legendre 2",
    'P': "sympy assoc_legendre 3",
    'j': "sympy jacobi 4",
    'l': "sympy laguerre 2",
    'L': "sympy assoc_laguerre 3",
    'h': "sympy hermite 2",
    'H': "sympy hermite_prob 2",
    't': "sympy chebyshevt 2",
    'u': "sympy chebyshevu 2",
    'c': "sympy gegenbauer 3",
    'y': "sympy Ynm 4",
  },

  // [#][?] prefix: SymPy commands for querying properties of an expression
  query: {
    //'a': "sympy assumptions 1",  // TODO: this seems to have changed in sympy 1.15
    //'d': "sympy dominant 2",  // TODO: need to import sympy.series.limitseq.dominant
    'c': "sympy is_convex 2",
    'm': "sympy maximum 2",
    'M': "sympy minimum 2",
    'p': "sympy periodicity 2",
    's': "sympy singularities 2",
    'S': "sympy stationary_points 2",
  },

  // [#][m] prefix: SymPy "manipulation" commands; these change or rearrange
  // the expression without changing the mathematical meaning.
  manipulate: {
    'a': "sympy apart 1",
    'c': "sympy collect 2",
    'C': "sympy cancel 1",
    'f': "sympy expand_func 1",  // TODO: doesn't work for Gamma(x+3)
    'g': "sympy trigsimp 1",
    'G': "sympy expand_trig 1",
    'L': "sympy logcombine 1",  // TODO: same problem as expand_power_base
    'p': "sympy expand_power_base 1",  // TODO: doesn't seem to work right on e.g. (xy)^a
    'P': "sympy expand_power_exp 1",
    't': "sympy together 1",
  },

  // [#][l] prefix: Matrix and linear algebra commands
  linear_algebra: {
    'c': "sympy .charpoly 1",  // TODO: postprocess PurePoly result
    'C': "sympy .cholesky 1",  // TODO: verify
    'd': "sympy .diagonalize 1",
    'D': "sympy .dual 1",
    // 'e': "sympy .eigenvals 1",  // TODO: fix these
    // 'E': "sympy .eigenvects 1",
    'f': "sympy .cofactor_matrix 1",
    'i': "sympy .inv 1",
    'I': "sympy .pinv 1",  // pseudoinverse
    'j': "sympy .jacobian 2",  // TODO: test
    'k': "sympy .nullspace 1",  // k = kernel
    'l': "sympy .LUdecomposition 1",  // TODO: handle 3rd return value better
    'L': "sympy .LUsolve 2",
    'n': "sympy .normalized 1",
    'N': "sympy .norm 1",
    'R': "sympy .rref 1",  // TODO: handle the 2-element result tuple
    's': "sympy .singular_value_decomposition 1",
    'S': "sympy .singular_values 1",
    'q': "sympy .QRdecomposition 1",
    //'Q': "sympy .QRsolve 2",  // not really needed, just use LRsolve
    'x': "sympy .cross 2",
  },

  // [#][q] prefix: differential equation commands
  diffeq: {
    'c': "sympy classify_ode 1",
    'C': "sympy classify_ode 2",
    'z': "sympy classify_pde 1",  // TODO: better keybinding
    'Z': "sympy classify_pde 2",
    'k': "sympy checkodesol 2",  // TODO: better keybinding
    'K': "sympy checkodesol 3",  // TODO: also checkpdesol
    'p': "sympy pdsolve 1",
    'P': "sympy pdsolve 2",
    'v': "all_on_left true;sympy dsolve 1",
    'V': "all_on_left true;sympy dsolve 2",
  },

  // [#][t] prefix: SymPy integral transforms
  integral_transform: {
    '-': "mode inverse_transform",
    'F': "sympy fourier_transform 3",
    'f': "push x;push k;sympy fourier_transform 3",
    'C': "sympy cosine_transform 3",
    'c': "push x;push k;sympy cosine_transform 3",
    'S': "sympy sine_transform 3",
    's': "push x;push k;sympy sine_transform 3",
    'M': "sympy mellin_transform 3",
    'm': "push x;push s;sympy mellin_transform 3",
    'L': "sympy laplace_transform 3",
    'l': "push t;push s;sympy laplace_transform 3",
    'H': "sympy hankel_transform 4",
  },

  // [#][t][-] prefix: SymPy inverse integral transforms
  inverse_transform: {
    '-': "mode integral_transform",
    'F': "sympy inverse_fourier_transform 3",
    'f': "push k;push x;sympy inverse_fourier_transform 3",
    'C': "sympy inverse_cosine_transform 3",
    'c': "push k;push x;sympy inverse_cosine_transform 3",
    'S': "sympy inverse_sine_transform 3",
    's': "push k;push x;sympy inverse_sine_transform 3",
    'M': "sympy inverse_mellin_transform 4",
    'm': "push s;push x;sympy inverse_mellin_transform 4",
    'L': "sympy inverse_laplace_transform 3",
    'l': "push s;push t;sympy inverse_laplace_transform 3",
    'H': "sympy inverse_hankel_transform 4",
  },

  // [@] prefix: \mathcal letters (uppercase only)
  calligraphic: {
    '[alpha]': "push_last_keypress;uppercase;typeface calligraphic",
    '@': "push @",  // undocumented
  },

  // [%] prefix: \mathbb letters (uppercase only except 'k')
  blackboard: {
    '[alpha]': "push_last_keypress;uppercase;typeface blackboard",
    'k': "push k;typeface blackboard",  // there's (only) a lowercase k in LaTeX (aka \Bbbk).
    '%': "push \\%",  // undocumented
  },

  // [&] prefix: \mathscr letters (uppercase only)
  script: {
    '[alpha]': "push_last_keypress;uppercase;typeface script",
    '&': "push \\&",  // undocumented
  },

  // [;] or [:] prefix: Greek letters
  greek: {
    'a': "push \\alpha",      'b': "push \\beta",
    'c': "push \\xi",         'd': "push \\delta",
    'e': "push \\epsilon",    'f': "push \\phi",
    'g': "push \\gamma",      'h': "push \\eta",
    'i': "push \\iota",       'j': "push \\varphi",
    'k': "push \\kappa",      'l': "push \\lambda",
    'm': "push \\mu",         'n': "push \\nu",
    'o': "push \\omega",      'p': "push \\pi",
    'q': "push \\vartheta",   'r': "push \\rho",
    's': "push \\sigma",      't': "push \\tau",
    'u': "push \\upsilon",    'v': "push \\theta",
    'w': "push \\omega",      'x': "push \\chi",
    'y': "push \\psi",        'z': "push \\zeta",

    'A': "push A",            'B': "push B",
    'C': "push \\Xi",         'D': "push \\Delta",
    'E': "push \\varepsilon", 'F': "push \\Phi",
    'G': "push \\Gamma",      'H': "push \\mho",
    'I': "push I",            'J': "push \\Phi",
    'K': "push \\varkappa",   'L': "push \\Lambda",
    'M': "push \\varpi",      'N': "push \\nabla",
    'O': "push \\Omega",      'P': "push \\Pi",
    'Q': "push \\Theta",      'R': "push \\varrho",
    'S': "push \\Sigma",      'T': "push \\varsigma",
    'U': "push \\Upsilon",    'V': "push \\Theta",
    'W': "push \\Omega",      'X': "push X",
    'Y': "push \\Psi",        'Z': "push Z",

    // '6': "push \\digamma",

    '2': "mode variant_greek",
    ';': "infix semicolon",
    ':': "infix :",
  },

  // [;][2] prefix: "variant" uppercase Greek letters
  // (these are italic versions of the normal ones)
  variant_greek: {
    'c': "push \\varXi",       'C': "push \\varXi",
    'd': "push \\varDelta",    'D': "push \\varDelta",
    'f': "push \\varPhi",      'F': "push \\varPhi",
    'g': "push \\varGamma",    'G': "push \\varGamma",
    'l': "push \\varLambda",   'L': "push \\varLambda",
    'o': "push \\varOmega",    'O': "push \\varOmega",
    'p': "push \\varPi",       'P': "push \\varPi",
    'q': "push \\varTheta",    'Q': "push \\varTheta",
    's': "push \\varSigma",    'S': "push \\varSigma",
    'u': "push \\varUpsilon",  'U': "push \\varUpsilon",
    'v': "push \\varTheta",    'V': "push \\varTheta",
    'y': "push \\varPsi",      'Y': "push \\varPsi",
  }
};


export { Keymap };
