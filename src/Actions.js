
// Editor action commands, invoked from keybindings (from Keymap.js).
// The main class InputContext here manages the editor state and dispatches
// commands from the keymap according to user input.

import {
  AppState, Document, Stack, TextEntryState, LatexEmitter,
  ExprPath, ExprItem, TextItem, CodeItem
} from './Models';
import {
  Expr, CommandExpr, FontExpr, InfixExpr, PrefixExpr,
  PostfixExpr, FunctionCallExpr, PlaceholderExpr, TextExpr,
  SubscriptSuperscriptExpr, DelimiterExpr,
  ArrayExpr, TensorExpr, SequenceExpr
} from './Exprs';
import {
  PyodideInterface, SymPyCommand, ExprToSymPy,
  double_to_expr
} from './SymPy';
import {
  pyodide_initcode_string
} from './PyodideWorker';
import {
  ExprParser
} from './Parsers';


// This acts as a sort of extension to the main App component.
// Any method starting with do_ can be directly invoked by keybindings.
// TODO: rename -> EditorActions or something
class InputContext {
  constructor(app_component, pyodide_interface, settings) {
    this.app_component = app_component;
    this.pyodide_interface = pyodide_interface;
    this.settings = settings;
    this.mode = 'base';  // current keymap mode
    this._reset();

    // Input locking / background commands:
    //
    // During a Pyodide/SymPy background computation, we need to "lock"
    // keyboard input temporarily to avoid user commands possibly happening when
    // they're not intended.  For example: enter 'x', start a SymPy command
    // consuming 'x', then enter 'y' while the computation is running.  When
    // the command completes, 'f(x)' will be pushed onto the stack so we now
    // have 'y f(x)', while according to the user input order it should have
    // been 'f(x) y'.
    //
    // For long-running computations, we have the special visible indication of
    // the currently-running command with its arguments shown (always floating at
    // the bottom of the stack screen) so the user "knows" the result will be
    // pushed onto the stack once finished, but for short-running computations
    // there is no visible indication because we want to avoid sub-100ms "flicker"
    // for commands that finish quickly.  So during the short interval between
    // starting a Pyodide command and switching into long-running mode, user input
    // will be buffered up to be replayed later (after switching out of short-running
    // mode, including for commands that result in an error).
    //
    // Basically, for short-running computations we want to "simulate" it
    // being a synchronous, blocking command, while for long-running computations
    // we want the user to continue working on other things while the computation
    // runs in the background, with a visual indicator that this is happening and
    // the understanding that the result will be written to the current stack top
    // when finished.
    this.input_locked = false;
    this.key_buffer = [];

    // Current prefix argument for commands like Swap; can be one of:
    //   null - no current prefix argument
    //   >= 0 - normal prefix argument
    //   < 0  - "all" prefix argument (apply to all available items)
    // Prefix arguments are cleared after any normal command is executed
    // or if there's an error.  "Normal" command means anything that's not
    // another prefix argument key.
    this.prefix_argument = null;

    // Number of rows specified in do_matrix().  This will be used by
    // a subsequent do_finish_build_matrix() command.
    this.matrix_row_count = null;

    // If non-null, text-entry mode is active and the entry line will appear at the
    // bottom of the stack panel.  this.text_entry will be a TextEntryState object.
    this.text_entry = null;
  }

  lock_input() {
    this.input_locked = true;
    this.input_locked_at = Date.now();
    this.key_buffer = [];
  }

  is_input_locked() {
    if(this.input_locked && (Date.now() - this.input_locked_at > 1000)) {
      // Auto-unlock input if it's been locked too long (probably due
      // to a glitch).  Shouldn't normally happen.  Discard any buffered
      // keys if this happens.
      console.log('Input locked too long, auto-unlocking');
      this.input_locked = false;
      this.key_buffer = [];
    }
    return this.input_locked;
  }

  // Replay any buffered input, returning the new AppState.
  unlock_input(app_state) {
    if(!this.input_locked)
      return app_state;
    this.input_locked = false;
    // NOTE: Replaying the buffered keys may eventually execute
    // something that locks input again, so stop replaying keys
    // if this happens.  We'll eventually get another unlock_input().
    while(!(this.key_buffer.length === 0 || this.input_locked)) {
      const key = this.key_buffer.shift();
      const [, new_app_state] = this.handle_key(app_state, key);
      app_state = new_app_state;
    }
    return app_state;
  }

  // Returns [was_handled, new_app_state].
  // NOTE: was_handled just indicates that a keybinding was found; it doesn't necessarily mean
  // that the command succeeded without error.
  handle_key(app_state, key) {
    if(this.is_input_locked()) {
      // Limit the max size of the key buffer.  It's only locked during short
      // computations so we only need to keep track of a few keystrokes.
      if(this.key_buffer.length < 20)
        this.key_buffer.push(key);
      return [
        false,  /* prevents it from updating state/undo-stack, etc. */
        app_state
      ];
    }
    // If a popup panel (files/helptext) is active, always use its dedicated keymap.
    const effective_mode = this.settings.popup_mode || this.mode;
    const command = this.settings.current_keymap
          .lookup_binding(effective_mode, key);
    if(command) {
      this.last_keypress = key;
      const new_app_state = this.process_command(command, app_state);
      return [true, new_app_state || app_state];
    }
    else
      return [false, app_state];
  }

  // Returns the new AppState, or null if anything failed.
  process_command(command, app_state) {
    // Command strings are of the form:
    //   'piece1;piece2;piece3'
    // where the pieces are subcommands to be executed as a batch.
    // Each piece in turn is a space-separated list where the first item
    // is the command name and the remainder are arguments to the command.
    // To put a literal semicolon into a command, write out 'semicolon'.
    const commands = command.split(';').map(
      piece => piece.split(' ').map(
        token => token.replaceAll('semicolon', ';')));
    return this.process_command_batch(commands, app_state);
  }

  // Process a batch of commands as a unit, returning the new AppState (or null if any of them failed).
  // Each command is of the form [command_name, param1, param2, ...]
  process_command_batch(commands, app_state) {
    this.perform_undo_or_redo = null;
    for(const [command_index, command] of commands.entries()) {
      const [command_name, ...parameters] = command;
      const handler_function = this['do_' + command_name];
      if(!handler_function)
        return null;
      try {
        this.app_state = app_state;
        // Reset context variables for the handler functions to use.
        this._reset();
        // For multi-command "macro" keybindings, hide the prefix_argument
        // from the individual commands beyond the first one.  Otherwise, the (same)
        // prefix argument would be passed along to each command separately with
        // possibly unwanted side effects, e.g.: "something_using_prefix;swap"
        // (we don't want 'swap' to get a spurious prefix argument).
        // TODO: Maybe have something like 'this.saved_prefix_argument' for special
        // cases where the prefix argument is actually needed.
        const suppress_prefix_argument = command_index >= 1;
        let old_prefix_argument = this.prefix_argument;
        if(suppress_prefix_argument)
          this.prefix_argument = null;
        // Execute the handler and assemble the new state.
        // The action handler function is expected to return the "new" (updated) stack,
        // or null/undefined to indicate no changes (leaving any arguments on the stack).
        // Helper functions like .notify() therefore should return 'undefined' so the
        // action handler functions can do "return this.notify('...')" etc.
        const new_stack = (handler_function.bind(this))(app_state.stack, ...parameters);
        // Restore prefix argument for multi-command keybindings (see above).
        if(suppress_prefix_argument)
          this.prefix_argument = old_prefix_argument;
        let new_app_state = new AppState(
          new_stack || app_state.stack,
          this.new_document || app_state.document,
          app_state.properties);
        // Mark app state as 'dirty' (unsaved changed) if anything changed, but not if
        // suppress_undo() has been called, which indicates a minor action like changing
        // the document selection.
        new_app_state.is_dirty = app_state.is_dirty ||
          (this.perform_undo_or_redo !== 'suppress' && !new_app_state.same_as(app_state));
        if(this.file_saved_or_loaded)
          new_app_state.is_dirty = false;
        app_state = new_app_state;
        // Switch back into base mode if the mode was not explicitly set by the handler.
        this.mode = this.new_mode || 'base';
        // Clear the prefix argument if the last command was not explicitly 'prefix_argument'.
        if(!this.preserve_prefix_argument)
          this.prefix_argument = null;
      } catch(e) {
        this.error_flash_stack();
        this.perform_undo_or_redo = null;
        this.mode = 'base';
        this.prefix_argument = null;
        this.text_entry = null;  // cancel text entry, losing the edited_item (normally shouldn't happen)
        if(!['stack_underflow', 'stack_type_error', 'prefix_argument_required'
            ].includes(e.message)) {
          // "Normal" errors like stack underflow don't display a message
          // (only flash the screen).  Others errors will be shown in red.
          this.report_error(e.message, e.offending_expr);
        }
        if(this.settings.debug_mode)
          throw e;  // don't "hide" exceptions in debug mode
        return null;
      }
      finally {
        // Avoid holding references longer than needed.
        this.app_state = null;
        this.new_document = null;
      }
    }
    return app_state;
  }

  // Clear the input context variables in preparation to handle a new command.
  // TODO: maybe have this.changed.mode, this.changed.document etc.
  _reset() {
    // Watch to see if the handler sets new_mode.  If it does, switch to that
    // mode after the command is finished, but otherwise switch back to base mode.
    this.new_mode = null;
    // The handler function will set this if the document changes.
    // (Stack changes are expected to be returned by the handler function.)
    this.new_document = null;
    // This will be set to true if anything changed about the file list /
    // file selection.  The file_manager.available_files will be reloaded from
    // localStorage and the FileManagerComponent will be re-rendered
    // (so this is set even for things like changing the selected_filename).    
    this.files_changed = false;
    // This will be set to true if the current app_state was saved or loaded by this action.
    // This indicates that the app state's dirty flag should be cleared.
    this.file_saved_or_loaded = false;
    // If this is set to true, the prefix_argument will be kept as it as (otherwise it's reset to
    // null after each action).
    this.preserve_prefix_argument = false;
    // If set, this will be displayed as a transient notification in
    // the stack area.  Cleared after every keypress.
    this.notification_text = null;
    this.error_message = null;
    this.pyodide_interface.clear_if_errored();
    // Special indicator to help control the undo stack:
    //   null - save state to undo stack after this action as normal
    //   'undo' - request an undo
    //   'redo' - request a redo of last saved undo state (if any)
    //   'suppress' - perform action as normal, but don't save state to the undo state
    //                (used for 'minor' actions that don't warrant undo tracking)
    //   'clear' - undo stack will be reset (e.g. when loading a new document)
    this.perform_undo_or_redo = null;
  }

  // NOTE: This doesn't raise an exception, it only records the error message
  // for subsequent display.
  // TODO: optional flash_stack / flash_document argument
  // TODO: offending_expr should be offending_expr_path (or just remove it)
  report_error(message, offending_expr) {
    this.error_message = {
      message: message,
      offending_expr: offending_expr
    };
  }

  switch_to_mode(new_mode) { this.new_mode = new_mode; }

  update_document(new_document) { this.new_document = new_document;  }

  notify(text) { this.notification_text = text; }

  // Don't include the results of this action in the undo stack.
  // This will also suppress marking the app state 'dirty' (unsaved changes).
  suppress_undo() { this.perform_undo_or_redo = 'suppress'; }

  change_selected_filename(filename) {
    let file_manager = this.app_component.state.file_manager
    const settings = this.settings;
    file_manager.selected_filename = filename;
    file_manager.save_settings(settings);
    this.files_changed = true;
  }

  // "Flash" the stack or document panel with a CSS animation to indicate an error.
  // This requires some special handling due to a limitation of CSS animations:
  // 
  // The stack and document panel elements both start with a paused error-flash
  // animation that runs for 1 cycle.  We trigger the animation by setting the
  // play-state to running.  Unfortunately, with CSS, there is no clean way of
  // actually restarting the animation to prepare for the next error.  The usual
  // hack to get around this is to remove a CSS class with the animation rule,
  // trigger a browser re-layout (by querying a property such as elt.offsetWidth),
  // and then re-add the CSS class to reset the animation.  Instead of that,
  // we alternate between two identical sets of keyframes by changing the animation
  // name itself (no manipulation of CSS classes).  Once the animation name is
  // changed, the "new" animation starts again at the beginning in the paused state,
  // and we can immediately trigger it by setting the play state to running.
  //
  // 'animation_base_name' is either 'errorflash_stack' or 'errorflash_document'
  // and the "theme" (sepia/eink) and '_1' or '_2' are appended to this to flip
  // between the alternate identical animations.
  error_flash_element(dom_element, animation_base_name) {
    // NOTE: 'inverse_video' needs no special handling here.
    // It's treated as if it were the default theme/filter.
    const theme_suffix =
          this.settings.filter === 'sepia' ? '_sepia' :
          this.settings.filter === 'eink' ? '_eink' : '';
    // First, explicitly pause the animation to re-arm it before the new
    // animation name is set.
    dom_element.style.animationPlayState = 'paused';
    // Switch to the alternate animation name and set it running.
    const animation_names = ['_1', '_2'].map(suffix =>
      [animation_base_name, theme_suffix, suffix].join(''));
    dom_element.style.animationName = animation_names[
      dom_element.style.animationName === animation_names[0] ? 1 : 0];
    dom_element.style.animationPlayState = 'running';
  }

  error_flash_stack() {
    if(this.settings.layout.stack_split === 0)
      return this.error_flash_document();
    else
      return this.error_flash_element(
        document.getElementById('stack_panel'),
        'errorflash_stack');
  }

  error_flash_document() {
    if(this.settings.layout.stack_split === 100)
      return this.error_flash_stack();
    else
      return this.error_flash_element(
        document.getElementById('document_panel'),
        'errorflash_document');
  }

  do_pass() {}  // no-op; can be used to drop prefix argument in multi-command keybindings
  do_cancel() {}  // also no-op, but may abort multi-command keybindings in the future
  do_mode(stack, new_mode) { this.switch_to_mode(new_mode); }
  do_undo() { this.perform_undo_or_redo = 'undo'; }
  do_redo() { this.perform_undo_or_redo = 'redo'; }

  // Hook for [$][~] debugging command.
  do_debug(stack) {
    const [, item] = stack.pop_items(1);
    console.log(item);
    return stack;
  }

  do_subscript(stack, autoparenthesize) {
    return this._build_subscript_superscript(stack, true, autoparenthesize);
  }
  do_superscript(stack, autoparenthesize) {
    return this._build_subscript_superscript(stack, false, autoparenthesize);
  }
  // Second-to-top stack item becomes the base, while the stack top becomes the
  // subscript or superscript depending on 'is_subscript'.
  _build_subscript_superscript(stack, is_subscript, autoparenthesize) {
    const [new_stack, base_expr, child_expr] = stack.pop_exprs(2);
    const new_expr = base_expr.with_subscript_or_superscript(
      child_expr, is_subscript,
      autoparenthesize === 'false' ? false :
        autoparenthesize === 'true' ? true :
        this.settings.autoparenthesize);
    return new_stack.push_expr(new_expr);
  }

  // Add a \prime to the stack top; this is almost like do_superscript with \prime
  // but needs some special handling to coalesce multiple \prime into a single superscript.
  do_prime(stack) {
    const [new_stack, base_expr] = stack.pop_exprs(1);
    // For function calls, put the prime on the function name instead of
    // the expression as a whole: f(x) -> f'(x).
    if(base_expr.is_function_call_expr())
      return new_stack.push_expr(new FunctionCallExpr(
        base_expr.fn_expr.with_prime(false /* don't parenthesize */),
        base_expr.args_expr));
    else
      return new_stack.push_expr(
        base_expr.with_prime(this.settings.autoparenthesize));
  }

  // x y => \overset{y}{x} (or \underset)
  // If x is an InfixExpr, however, the \overset or \underset is applied
  // to its split_at_index operator instead.  This can be used to add text or
  // expressions over/under arrows.
  do_overunderset(stack, operator_type = 'overset') {
    const [new_stack, base_expr, arg_expr] = stack.pop_exprs(2);
    let new_expr;
    if(base_expr.is_infix_expr()) {
      const operator_index = base_expr.split_at_index;
      const new_operator_expr = new CommandExpr(
        operator_type, [arg_expr, base_expr.operator_exprs[operator_index]]);
      new_expr = base_expr.replace_subexpression(
        operator_index*2 + 1, new_operator_expr);
    }
    else
      new_expr = new CommandExpr(operator_type, [arg_expr, base_expr]);
    return new_stack.push_expr(new_expr);
  }

  do_increment(stack, amount_string) {
    const [new_stack, expr] = stack.pop_exprs(1);
    let amount = parseInt(amount_string);
    // Prefix argument overrides the amount_string, but sign is kept
    // (so that decrement works as expected).  This is undocumented and
    // since [/] doesn't allow full prefix arguments anyways it's not
    // very useful yet (only [/][2][u] works).
    if(this.prefix_argument !== null && this.prefix_argument > 0)
      amount = this.prefix_argument * (amount > 0 ? 1 : -1);
    return new_stack.push_expr(expr.increment(amount));
  }

  /* Execute a SymPy command via Pyodide (see SymPy.js).
     This starts the command "in the background" by passing it to the Pyodide
     web worker.  Some time later the command will (hopefully) complete; when
     that happens the result is asynchronously pushed onto the stack by the
     PyodideInterface. */
  /* For short-running commands, keystrokes are buffered up to be replayed later
     while the command is running.  See the comment in InputContext.constructor
     for more information on this. */
  do_sympy(stack, function_name, arg_count_string) {
    const arg_count = parseInt(arg_count_string);
    const [new_stack, ...arg_exprs] = stack.pop_exprs(arg_count);
    const command = new SymPyCommand(function_name, arg_exprs);
    this.pyodide_interface.start_executing(command);
    return new_stack;
  }

  // Terminate the Pyodide web worker if it's running.
  do_sympy_terminate(stack) {
    const pyodide = this.app_component.state.pyodide_interface;
    const terminated = pyodide.terminate_pyodide_worker();
    this.notify(terminated ? 'Pyodide worker terminated' : 'Pyodide not running');
    return stack;
  }

  // Take an expression and variable from the stack and convert it into the
  // four arguments required for SymPy's series() command.
  // The 'variable' expression be a plain variable like 'x' or an equation
  // like 'x=2'; the Taylor expansion will be about this point (defaulting to 0).
  // The order of the expansion is taken from prefix argument, defaulting to O(x^6).
  do_sympy_convert_series_arguments(stack) {
    const [new_stack, expr, variable_spec_expr] = stack.pop_exprs(2);
    let x_expr = null, x0_expr = null;
    if(variable_spec_expr.is_infix_expr()) {
      // Expect 'x=x0'.
      if(variable_spec_expr.operator_text() !== '=')
        return this.report_error('Expected x=x0 expression', variable_spec_expr);
      [x_expr, x0_expr] = ['left', 'right'].map(side =>
        variable_spec_expr.extract_side_at(
          variable_spec_expr.split_at_index, side));
    }
    else {
      // Plain variable name; assume x0=0.
      x_expr = variable_spec_expr;
      x0_expr = TextExpr.integer(0);
    }
    const order = this._get_prefix_argument(6, 6);
    return new_stack.push_all_exprs([
      expr, x_expr, x0_expr,
      TextExpr.integer(order)]);
  }

  // This has been replaced with SymPy nsimplify().
  // do_rationalize(stack) {
  //   const [new_stack, expr] = stack.pop_exprs(1);
  //   const result_expr = RationalizeToExpr.rationalize_expr(expr);
  //   return new_stack.push_expr(result_expr);
  // }

  do_prefix_argument(stack) {
    const key = this.last_keypress;
    this.suppress_undo();
    this.switch_to_mode(this.mode);  // preserve current mode
    this.preserve_prefix_argument = true;
    let new_prefix_argument = null;
    if(/^[0-9]$/.test(key)) {
      const value = parseInt(key);
      if(this.prefix_argument !== null && this.prefix_argument > 0) {
        // Multi-digit prefix argument.
        new_prefix_argument = 10*this.prefix_argument + value;
      }
      else new_prefix_argument = value;
      // Cap maximum value to avoid possible pathological cases (loops, etc).
      new_prefix_argument = Math.min(9999, new_prefix_argument);
    }
    else if(key === '*')
      new_prefix_argument = -1;
    this.prefix_argument = new_prefix_argument;
    return stack;
  }

  // Convenience function for interpreting the prefix_argument in commands that support it.
  _get_prefix_argument(default_value, all_value) {
    if(this.prefix_argument === null)
      return default_value;
    else if(this.prefix_argument < 0)
      return all_value;
    else
      return this.prefix_argument;
  }

  // A nonzero prefix argument is required.
  // star_ok means that a prefix argument of * is acceptable (defaults to false).
  _require_prefix_argument(star_ok) {
    if(this.prefix_argument === null ||
       (star_ok && this.prefix_argument === 0) ||
       (!star_ok && this.prefix_argument <= 0))
      throw new Error('prefix_argument_required');
    else
      return this.prefix_argument;
  }

  // Duplicate the top N stack items (default=1).
  do_dup(stack) {
    const arg = this._get_prefix_argument(1, stack.depth());
    const [new_stack, ...items] = stack.pop_items(arg);
    const new_items = items.map(item => item.clone());  // keep item serial_numbers unique
    return new_stack.push_all_items(items.concat(new_items));
  }

  // Drop the top N stack items (default=1).
  do_pop(stack) {
    const arg = this._get_prefix_argument(1, stack.depth());
    const [new_stack, ..._items] = stack.pop_items(arg);
    return new_stack;
  }

  // Drop the Nth stack item (default=2, i.e.: a b -> b)
  do_nip(stack) {
    const arg = this._get_prefix_argument(2, stack.depth());
    const [new_stack, ...items] = stack.pop_items(arg);
    return new_stack.push_all_items(items.slice(1));
  }

  // Reverse top N stack items (default=2)
  do_swap(stack) {
    const arg = this._get_prefix_argument(2, stack.depth());
    const [new_stack, ...items] = stack.pop_items(arg);
    items.reverse();
    return new_stack.push_all_items(items);
  }

  // Copy stack top above the current Nth stack item.
  // Default argument of 2 is: a b => b a b
  // Argument of 1 acts as "dup".
  do_tuck(stack) {
    const arg = this._get_prefix_argument(2, stack.depth());
    const [new_stack, ...items] = stack.pop_items(arg);
    if(items.length > 0)
      return new_stack.push_all_items([items.at(-1).clone(), ...items]);
    else return new_stack;
  }

  // Pick the Nth item from the stack and copy it to the stack top.
  // Default argument of 2 is: a b => a b a
  do_over(stack) {
    const arg = this._get_prefix_argument(2, stack.depth());
    const [new_stack, ...items] = stack.pop_items(arg);
    if(items.length > 0)
      return new_stack.push_all_items([...items, items[0].clone()]);
    else return new_stack;
  }

  // Rotate N top stack items (default=3: a b c => b c a)
  do_rot(stack) {
    const arg = this._get_prefix_argument(3, stack.depth());
    const [new_stack, ...items] = stack.pop_items(arg);
    if(items.length > 0)
      return new_stack.push_all_items(
        [...items.slice(1), items[0]]);
    else return new_stack;
  }

  // Rotate N top stack items backwards (default=3: a b c => c a b)
  do_unrot(stack) {
    const arg = this._get_prefix_argument(3, stack.depth());
    const [new_stack, ...items] = stack.pop_items(arg);
    if(items.length > 0)
      return new_stack.push_all_items(
        [...items.slice(-1), ...items.slice(0, -1)]);
    else return new_stack;
  }

  // Remove all but the top N stack items (default=1).
  do_keep(stack) {
    const arg = this._get_prefix_argument(1, stack.depth());
    const [new_stack, ...items] = stack.pop_items(arg);
    return new_stack
      .pop_items(new_stack.depth())[0]
      .push_all_items(items);
  }

  // amount_string: integer or 'top'/'bottom'
  do_change_document_selection(stack, amount_string) {
    this.suppress_undo();
    if(this.settings.dock_helptext) {
      // When the helptext is docked, treat 'change document selection' commands
      // as scrolling the helptext instead.  Do an ad-hoc conversion from number
      // of items scrolled to percentage of panel height scrolled.
      const percentage_string =
            ['top', 'bottom'].includes(amount_string) ? amount_string :   
            parseInt(amount_string) > 3 ? '75' :
            parseInt(amount_string) < -3 ? '-75' :
            parseInt(amount_string) > 0 ? '25' : '-25';
      return this.do_scroll(
        stack, 'document_panel', 'vertical', percentage_string);
    }
    else {
      const document = this.app_state.document;
      let amount =
          amount_string === 'top' ? -document.item_count() :
          amount_string === 'bottom' ? document.item_count() :
          parseInt(amount_string);
      // Prefix argument can override the amount in the parameter, but the sign
      // stays the same (e.g. [Tab][5][ArrowUp] scrolls by -5).
      if(this.prefix_argument !== null && this.prefix_argument > 0)
        amount = Math.sign(amount) * this.prefix_argument;
      this.update_document(document.move_selection_by(amount));
      return stack;
    }
  }

  // amount_string: integer or 'top'/'bottom'
  do_shift_document_selection(stack, amount_string) {
    // Ignore these commands while the helptext is docked (the document contents
    // are obscured so this is probably a user mistake).
    if(this.settings.dock_helptext)
      return stack;
    const document = this.app_state.document;
    let amount =
        amount_string === 'top' ? 1 - document.selection_index :
        amount_string === 'bottom' ? document.item_count() - document.selection_index :
        parseInt(amount_string);
    if(this.prefix_argument !== null && this.prefix_argument > 0)
      amount = Math.sign(amount) * this.prefix_argument;
    const new_document = document.shift_selection_by(amount);
    if(new_document)
      return this.update_document(new_document);
    else
      return this.error_flash_document();
  }

  do_save_file(stack) {
    const file_manager = this.app_component.state.file_manager;
    const filename = file_manager.current_filename;
    const save_result = file_manager.save_file(filename, this.app_state);
    if(save_result)
      this.notify('Error saving ' + filename + ': ' + save_result);
    else {
      this.change_selected_filename(filename);
      this.notify('Saved: ' + filename);
      // TODO: May or may not want to clear the undo stack after saving.
      // For now it's not cleared.  Corner case is: (1) save file (now dirty flag
      // is clear); (2) do some actions (dirty flag set); (3) save file again
      // (dirty flag clear); (4) undo actions back to state (1) where dirty flag
      // was clear.  Now the dirty flag is clear even though the current state is
      // different from the last-saved state at (3).
      // This also applies to save-as, new-file and (maybe) rename.
      //this.perform_undo_or_redo = 'clear';
      this.file_saved_or_loaded = true;
    }
    return stack;
  }

  // TODO: factor with do_save_file
  do_save_file_as(stack) {
    const file_manager = this.app_component.state.file_manager;
    let new_filename = window.prompt(
      'Enter the filename to save as',
      file_manager.generate_unused_filename(file_manager.current_filename));
    if(!new_filename)
      return stack;  // cancel
    new_filename = file_manager.sanitize_filename(new_filename);
    if(!new_filename) {
      alert('Invalid filename (must only contain letters, numbers and underscores)');
      return stack;
    }
    const save_result = file_manager.save_file(new_filename, this.app_state);
    if(save_result)
      this.notify('Error saving ' + new_filename + ': ' + save_result);
    else {
      this.notify('Saved as: ' + new_filename);
      file_manager.current_filename = new_filename;
      this.settings.last_opened_filename = new_filename;
      file_manager.save_settings(this.settings);
      this.change_selected_filename(new_filename);
      //this.perform_undo_or_redo = 'clear';
      this.file_saved_or_loaded = true;
    }
    return stack;
  }

  do_rename_selected_file(stack) {
    const file_manager = this.app_component.state.file_manager;
    const old_filename = file_manager.selected_filename;
    if(!old_filename)  // shouldn't happen
      return this.notify('No file selected to rename');
    const new_filename_unsanitized = window.prompt(
      ['Enter a new filename for "', old_filename, '":'].join(''));
    if(!new_filename_unsanitized) return stack;
    const new_filename = file_manager.sanitize_filename(new_filename_unsanitized);
    if(!new_filename) {
      alert('Invalid new filename (must only contain letters, numbers and underscores)');
      return stack;
    }
    const rename_result = file_manager
          .rename_file(old_filename, new_filename);
    if(rename_result)
      return this.notify(rename_result);
    this.change_selected_filename(new_filename);
    if(file_manager.current_filename === old_filename) {
      // Renaming the currently active file; point at the new one.
      file_manager.current_filename = new_filename;
      this.settings.last_opened_filename = new_filename;
      file_manager.save_settings(this.settings);
    }
    this.notify(['Renamed: ', old_filename, ' -> ', new_filename].join(''));
    //this.perform_undo_or_redo = 'clear';
    this.file_saved_or_loaded = true;
    return stack;
  }

  do_load_selected_file(stack) {
    let file_manager = this.app_component.state.file_manager
    const filename = file_manager.selected_filename;
    if(!filename)
      return this.error_flash_document();
    if(this.app_state.is_dirty &&
       window.confirm("The current document has unsaved changes.  Save it now?")) {
      this.do_save_file(stack);
      if(!this.file_saved_or_loaded)
        return stack;  // save failed
    }
    const new_app_state = file_manager.load_file(filename);
    if(new_app_state) {
      file_manager.selected_filename = file_manager.current_filename = filename;
      this.settings.last_opened_filename = filename;
      file_manager.save_settings(this.settings);
      this.notify('Loaded: ' + filename);
      this.perform_undo_or_redo = 'clear';
      this.file_saved_or_loaded = true;
      this.do_toggle_popup(new_app_state.stack, 'files');  // close file manager
      this.update_document(new_app_state.document);
      return new_app_state.stack;
    }
    else {
      this.notify('Could not load ' + filename);
      return stack;
    }
  }

  do_export_selected_file(stack) {
    const file_manager = this.app_component.state.file_manager;
    const filename = file_manager.selected_filename;
    if(!filename)
      return this.report_error('No file selected to export');
    const base64_string = file_manager.fetch_file_base64(filename);
    if(!base64_string)
      return this.report_error('Could not load file to export');
    // Send the file by creating a temporary <a> element and clicking it.
    const blob = new Blob([base64_string]);  // TODO: MIME type
    const anchor_elt = document.createElement('a');
    const file_url = URL.createObjectURL(blob);
    anchor_elt.href = file_url;
    anchor_elt.download = filename + '.rpx';
    document.body.appendChild(anchor_elt);
    anchor_elt.click();
    setTimeout(() => {
      document.body.removeChild(anchor_elt);
      URL.revokeObjectURL(file_url);
    }, 0);
    return stack;
  }

  do_start_new_file(stack) {
    let file_manager = this.app_component.state.file_manager;
    let new_filename = file_manager.generate_unused_filename(
      file_manager.current_filename || 'untitled');
    if(this.app_state.is_dirty &&
       window.confirm("The current document has unsaved changes.  Save it now?")) {
      this.do_save_file(stack);
      if(!this.file_saved_or_loaded)
        return stack;  // save failed
    }
    new_filename = window.prompt('Enter a filename for the new document', new_filename);
    if(!new_filename) return;
    new_filename = file_manager.sanitize_filename(new_filename || '');
    if(!new_filename) {
      alert('Invalid filename (must only contain letters, numbers and underscores)');
      return stack;
    }
    if(file_manager.has_file_named(new_filename)) {
      alert('A file named ' + new_filename + ' already exists.');
      return stack;
    }
    // This basically works like loading from a blank file.
    // The new file with its initial contents is saved immediately.
    const new_state = new AppState();
    const settings = this.settings;
    file_manager.save_file(new_filename, new_state);  // ignore errors saving new file
    settings.last_opened_filename = file_manager.current_filename = new_filename;
    file_manager.save_settings(settings);
    this.change_selected_filename(new_filename);
    this.notify('Started new file: ' + new_filename);
    this.perform_undo_or_redo = 'clear';
    this.file_saved_or_loaded = true;
    this.do_toggle_popup(new_state.stack, 'files');  // close file manager
    this.update_document(new_state.document);
    return new_state.stack;
  }

  do_select_adjacent_file(stack, offset_string) {
    const offset = parseInt(offset_string);
    const file_manager = this.app_component.state.file_manager;
    const new_selected_filename = file_manager.select_adjacent_filename(offset);
    this.change_selected_filename(new_selected_filename);
  }

  do_delete_selected_file(stack) {
    const file_manager = this.app_component.state.file_manager;
    const filename = file_manager.selected_filename;
    if(!filename) return this.error_flash_document();
    if(!window.confirm("Really delete \"" + filename + "\"?")) return;
    const result = file_manager.delete_file(filename);
    if(result) {
      // Error deleting file.
      this.notify(result);
    }
    else {
      this.notify('Deleted: ' + filename);
      this.files_changed = true;
    }
    return stack;
  }

  do_delete_all_files(stack) {
    const file_manager = this.app_component.state.file_manager;
    if(!(window.confirm("Really delete ALL files?  This cannot be undone, make sure to export anything you want to keep first.")
         && window.confirm("Please confirm once more that you want to delete all files.")))
      return stack;
    file_manager.delete_all_files();
    this.notify('All files deleted');
    this.files_changed = true;
    // NOTE: The current filename (document in memory) is still preserved,
    // so saving immediately with do_save_file() will recreate the current file.
    this.change_selected_filename(null);
    return stack;
  }

  // If 'preserve' is set, items are kept on the stack after copying them
  // into the document.  Otherwise, the items are removed from the stack.
  do_pop_to_document(stack, preserve) {
    const item_count = this._get_prefix_argument(1, stack.depth());
    const [new_stack, ...items] = stack.pop_items(item_count);
    const new_items = items.map(item => item.clone());
    const new_document = this.app_state.document.insert_items(new_items);
    this.update_document(new_document);
    return preserve ? stack : new_stack;
  }

  // NOTE: '*' prefix argument transfers all items from document to stack,
  // regardless of the selection index.  Otherwise, items are taken starting
  // at the current document selection index.
  do_extract_from_document(stack, preserve) {
    const document = this.app_state.document;
    let new_document, deleted_items;
    if(this.prefix_argument && this.prefix_argument < 0) {
      // Special case handling for '*' prefix argument.
      [new_document, deleted_items] = document.delete_all();
    }
    else {
      const item_count = this._get_prefix_argument(1 /*, document.items.length */);
      if(document.selection_index < item_count)
        return this.error_flash_document();  // not enough items available at/above selection
      [new_document, deleted_items] = document.delete_selection(item_count);
    }
    const new_items = deleted_items.map(item => item.clone());
    if(!preserve)
      this.update_document(new_document);
    return stack.push_all_items(new_items);
  }

  // Clear stack and/or document, according to 'which'.
  do_clear(stack, which = 'all') {
    this.notify(
      (which === 'all' ? 'Stack and document' :
       which === 'stack' ? 'Stack' : 'Document') + ' cleared');
    if(which === 'all' || which === 'document')
      this.update_document(new Document());
    return (which === 'all' || which === 'stack') ?
      new Stack() : stack;
  }

  // Put something on the stack.  If 'text' starts with \, it becomes
  // a CommandExpr (a LaTeX command), otherwise it will be a plain TextExpr.
  do_push(stack, text) {
    return stack.push_expr(Expr.text_or_command(
      text ?? '' /* handle 'push nothing' case */));
  }

  do_push_last_keypress(stack) {
    return stack.push_expr(new TextExpr(this.last_keypress));
  }

  do_push_placeholder(stack) {
    return stack.push_expr(new PlaceholderExpr());
  }

  do_push_separator(stack) {
    return stack.push_item(TextItem.separator_item());
  }

  // Like do_push, but use a PrefixExpr('-') for negative integers.
  do_integer(stack, integer_string) {
    return stack.push_expr(TextExpr.integer(integer_string));
  }

  // Used for \mathscr, \mathcal, \mathbb, which only have uppercase glyphs.
  // Stack top should be an ExprItem with a simple TextExpr.
  do_uppercase(stack) {
    const [new_stack, expr] = stack.pop_exprs(1);
    if(expr.is_text_expr())
      return new_stack.push_expr(
        new TextExpr(expr.text.toUpperCase()));
    else return stack;
  }

  // Pop arity_string items and turn them into an CommandExpr.
  do_operator(stack, opname, arity_string = '1') {
    const arity = parseInt(arity_string);
    const [new_stack, ...popped_exprs] = stack.pop_exprs(arity);
    const result_expr = new CommandExpr(opname, popped_exprs)
    return new_stack.push_expr(result_expr);
  }

  // Shortcut for 'operator frac 2'.
  do_fraction(stack) {
    const [new_stack, numerator_expr, denominator_expr] = stack.pop_exprs(2);
    return new_stack.push_expr(
      CommandExpr.frac(numerator_expr, denominator_expr));
  }

  // Set the typeface of the stack top, wrapping it in a FontExpr if it's not already.
  // If there is already a typeface set on the expr, it's replaced with the new one
  // (but the bold flag and any size adjustments are kept).
  do_typeface(stack, typeface) {
    let [new_stack, expr] = stack.pop_exprs(1);
    // Some command+typeface combinations are not supported or require conversion.
    if(expr.is_command_expr_with(0)) {
      const command_name = FontExpr
            .check_typeface_support_for_command(typeface, expr.command_name);
      if(command_name === false)
        return stack;  // don't do anything
      else expr = new CommandExpr(command_name);
    }
    const font_expr = FontExpr
          .wrap(expr)
          .with_typeface(typeface)
          .unwrap_if_possible();
    return new_stack.push_expr(font_expr);
  }

  // Increase or decrease the size of an expression via commands like \large and \small.
  // operation:
  //   'larger' or 'smaller': increase or decrease in steps of +/- 1.
  //   Limit is -4 <= size <= 5.
  do_size(stack, operation) {
    const delta = operation === 'larger' ? +1 : -1;
    const [new_stack, expr] = stack.pop_exprs(1);
    const font_expr = FontExpr.wrap(expr);
    const new_expr = font_expr
          .with_size_adjustment(font_expr.size_adjustment + delta);
    return new_stack.push_expr(new_expr.unwrap_if_possible());
  }

  // \sin{x} etc.  Works similarly to do_operator except the argument is autoparenthesized.
  // If superscript_text is given, the text is applied as a superscript to the function
  // itself (not to the argument).
  // NOTE: if superscript_text starts with '_', it's treated as a subscript instead.
  do_named_function(stack, funcname, superscript_text) {
    let [new_stack, arg_expr] = stack.pop_exprs(1);
    const orig_funcname = funcname;
    if(superscript_text !== undefined) {
      // \sin^2{arg} etc.  This is a little awkward because the "head" of the command (\sin^2) is
      // no longer a simple LaTeX command like other CommandExprs.  Fortunately, things work out fine
      // treating it as such by just textually concatenating the superscript (putting in explicit braces
      // if necessary).  For example: "sin^2" or "sin^{-1}".
      let sup_or_sub = '^';
      if(superscript_text.startsWith('_')) {
        sup_or_sub = '_';
        superscript_text = superscript_text.slice(1);
      }
      if(superscript_text.length > 1)
        superscript_text = ['{', superscript_text, '}'].join('');
      funcname = [funcname, sup_or_sub, superscript_text].join('');
    }
    if(this.settings.autoparenthesize)
      arg_expr = DelimiterExpr.parenthesize_for_argument(arg_expr);
    // \sech and \csch are are missing in LaTeX for some reason so they need to be special cased here.
    let expr;
    if(orig_funcname === 'sech' || orig_funcname === 'csch')
      expr = new CommandExpr('operatorname', [new TextExpr(funcname), arg_expr]);
    else
      expr = new CommandExpr(funcname, [arg_expr]);
    return new_stack.push_expr(expr);
  }

  // Create "full" derivative expressions (using \frac fraction bar).
  // The order of the derivative is 1 by default (d/dx), but a prefix
  // argument can be used to generate d^2/dx^2, etc.  A prefix argument
  // of [*] instead takes the order from the stack top to allow for
  // expressions like d^(n) / dx^(n).
  //
  // 'd_style' determines what to use for the "d" in the numerator or
  // denominator of the derivative:
  //   - 'normal': normal (italic) math font 'd/dx' notation
  //   - 'roman': d/dx notation with upright (roman) font
  //   - 'partial': '\partial / \partial x' notation
  //   - 'delta': \delta instead of \partial, for variational calculus commands
  //
  // 'operator_only' can be:
  //   'true': (the default) - don't include the differentiated expression in the
  //           result (e.g. x => d/dx)
  //   'false': the expression to be differentiated is taken from the
  //            stack: (y x => dy/dx)
  //
  // The arguments taken from the stack are: [f] x [order], where [f] and [order] are
  // optional, depending on the action's parameters and the prefix argument.
  do_build_derivative(stack, d_style, operator_only = 'true') {
    let new_stack = stack;
    const order = this._get_prefix_argument(1, -1);
    let order_expr = null;  // default order of 1: 'plain' dy/dx
    if(order < 0)  // [*] - take order expression from stack
      [new_stack, order_expr] = new_stack.pop_exprs(1);
    else if(order > 1)  // integer order from prefix argument
      order_expr = TextExpr.integer(order);
    // Get required 'x' argument (variable of differentiation).
    let variable_expr = null;
    [new_stack, variable_expr] = new_stack.pop_exprs(1);
    variable_expr = this._parenthesize_differential(variable_expr);
    const d_expr = this._differential_d(d_style);
    let top_expr = d_expr.with_superscript(order_expr /* null is ok */);
    // Get the expression to differentiate from the stack if specified:
    if(operator_only === 'false') {
      let differentiated_expr = null;
      [new_stack, differentiated_expr] = new_stack.pop_exprs(1);
      top_expr = top_expr.concatenate(
        this._parenthesize_differential(differentiated_expr));
    }
    const bottom_expr = d_expr.concatenate(
      order_expr ?
        variable_expr.with_superscript(order_expr) :
        variable_expr);
    return new_stack.push_expr(
      CommandExpr.frac(top_expr, bottom_expr));
  }

  // Create a differential expression like 'dx' from 'x' on the stack.
  // The prefix argument controls the order of the differential:
  //   0: => d (a "plain" differential operator)
  //   1: x => dx (the default)
  //   2: x => d^2 x
  //   *: x n => d^n x (order expression taken from the stack)
  // If 'take_subscript' is specified, the stack top becomes the
  // subscript of the 'd' (or whatever).  If the prefix argument
  // is also '*' in this case, the subscript is taken from the stack
  // first: f 5 x [/][*][T] => D^5_x f
  do_build_differential(stack, d_style, take_subscript = null) {
    let new_stack = stack;
    let d_expr = this._differential_d(d_style);
    if(take_subscript) {
      const [new_stack_2, subscript_expr] = new_stack.pop_exprs(1);
      d_expr = d_expr.with_subscript(subscript_expr);
      new_stack = new_stack_2;
    }
    let order_expr;
    const order = this._get_prefix_argument(1, -1);
    if(order === 0)  // prefix argument of 0 just puts a 'd'
      return new_stack.push_expr(d_expr);
    else if(order < 0)  // [*] takes the order expression from the stack
      [new_stack, order_expr] = new_stack.pop_exprs(1);
    else if(order > 1)  // d^2 x, etc.
      order_expr = TextExpr.integer(order);
    else  // default order of 1 gives a "plain" dx
      order_expr = null;
    const [new_stack_2, variable_expr] = new_stack.pop_exprs(1);
    const dx_expr = d_expr
          .with_superscript(order_expr)
          .concatenate(
            this._parenthesize_differential(variable_expr));
    return new_stack_2.push_expr(dx_expr);
  }

  // Create a differential form infix expression joined with \wedge:
  //   x y z => dx ^ dy ^ dz
  // The number of expressions to combine into the differential form
  // is given by the prefix argument (default 2) unless overridden by
  // the override_order parameter (this is used for some integral building
  // commands).
  do_build_differential_form(stack, d_style, override_order = null) {
    const order = override_order ?
          parseInt(override_order) :
          this._get_prefix_argument(2, stack.depth());
    if(order < 1) return stack;  // no-op
    const [new_stack, ...exprs] = stack.pop_exprs(order);
    const dx_exprs = exprs.map(expr => {
      // Don't add the 'd' to dots objects; this allows creation of
      // things like dx_1 ^ ... ^ dx_n
      const is_dots =
            expr.is_command_expr_with(0, 'cdots') ||
            expr.is_command_expr_with(0, 'dots');
      return is_dots ? expr :
        this._differential_d(d_style).concatenate(
          this._parenthesize_differential(expr));
    });
    const form_expr = InfixExpr.combine_infix_all(
      dx_exprs, new CommandExpr('wedge'));
    return new_stack.push_expr(form_expr);
  }

  _differential_d(style) {
    switch(style) {
    case 'roman': return FontExpr.roman_text('d');
    case 'total': return new TextExpr('D');
    case 'roman_total': return FontExpr.roman_text('D');
    case 'partial': return new CommandExpr('partial');
    case 'delta': return new CommandExpr('delta');
    case 'normal': default: return new TextExpr('d');
    }
  }

  // x => dx but -x => d(-x), etc.
  _parenthesize_differential(expr) {
    if(this.settings.autoparenthesize)
      return DelimiterExpr.parenthesize_for_power(expr);
    else return expr;
  }

  // Similar to do_operator, but implements some "hat special cases".
  // See the comment in Expr.with_hat().
  do_hat(stack, hat_op) {
    let [new_stack, expr] = stack.pop_exprs(1);
    return new_stack.push_expr(expr.with_hat(hat_op));
  }

  // Wrap expr in \htmlClass{...}
  // If it's already wrapped in the given class, unwrap it instead.
  // If class_name_2 is also provided, this cycles between:
  //    nothing -> class_name -> class_name_2 -> nothing
  do_html_class(stack, class_name, class_name_2) {
    let [new_stack, expr] = stack.pop_exprs(1);
    let new_class_name = null;
    if(expr.is_command_expr_with(2, 'htmlClass') &&
       expr.operand_exprs[0].is_text_expr()) {
      // It's already wrapped in \htmlClass
      if(expr.operand_exprs[0].text === class_name)
        new_class_name = class_name_2;  // might be null
      expr = expr.operand_exprs[1];  // strip existing \htmlClass
    }
    else
      new_class_name = class_name;
    if(new_class_name)
      expr = new CommandExpr('htmlClass', [new TextExpr(new_class_name), expr]);
    return new_stack.push_expr(expr);
  }

  // TODO: extra parameter to skip bolding subscripts/superscripts.
  // Generally, we don't want to skip that, but for some commands it would
  // be better to bold only the 'a' in 'a_1' (e.g.: [.][u]).
  do_make_bold(stack) {
    const [new_stack, item] = stack.pop_items(1);
    return new_stack.push_item(item.as_bold());
  }

  // side: 'left' or 'right'
  // If there is a DelimiterExpr on the stack, the corresponding delimiter side
  // is adjusted to be 'delimiter_type'.  Other expression types are wrapped in
  // a DelimiterExpr with a 'blank' on the opposite side.
  do_modify_delimiter(stack, delimiter_type, side) {
    const [new_stack, expr] = stack.pop_exprs(1);
    let new_expr = expr;
    if(expr.is_delimiter_expr())
      new_expr = new DelimiterExpr(
        side === 'left' ? delimiter_type : expr.left_type,
        side === 'right' ? delimiter_type : expr.right_type,
        expr.inner_expr,
        expr.fixed_size);
    else if(delimiter_type !== '.')
      new_expr = new DelimiterExpr(
        side === 'left' ? delimiter_type : '.',
        side === 'right' ? delimiter_type : '.',
        expr);
    return new_stack.push_expr(new_expr);
  }

  do_toggle_fixed_size_delimiters(stack) {
    const [new_stack, expr] = stack.pop_exprs(1);
    if(expr.is_delimiter_expr())
      return new_stack.push_expr(expr.as_fixed_size(!expr.fixed_size));
    else
      stack.type_error();
  }

  do_remove_delimiters(stack) {
    const [new_stack, expr] = stack.pop_exprs(1);
    if(expr.is_delimiter_expr())
      return new_stack.push_expr(expr.inner_expr);
    else
      return stack;  // not considered an error
  }

  // Combine expressions with an infix operator.
  // 'opname' can be either a \latex_command or a regular string like '+'
  do_infix(stack, opname) {
    const [new_stack, left_expr, right_expr] = stack.pop_exprs(2);
    const new_expr = left_expr.combine_infix(
      right_expr, Expr.text_or_command(opname));
    return new_stack.push_expr(new_expr);
  }

  // Like do_infix(), but instead of always combining 2 expressions with
  // an operator, the number to combine is taken from the prefix argument,
  // if any (defaulting to 2).  This is its own action instead of just having
  // do_infix() look at the prefix argument because we may not always want to
  // use the prefix argument when using 'infix' as a subcommand within a
  // multi-command keybinding.
  do_multi_infix(stack, opname, autoparenthesize = 'false') {
    const expr_count = this._get_prefix_argument(2, stack.depth());
    if(expr_count <= 1) return stack;
    const [new_stack, ...exprs] = stack.pop_exprs(expr_count);
    const operator_expr = Expr.text_or_command(opname);
    const operand_exprs = 
          (autoparenthesize === 'autoparenthesize' && this.settings.autoparenthesize) ?
          exprs.map(expr => DelimiterExpr.autoparenthesize(expr)) :
          exprs;
    return new_stack.push_expr(
      InfixExpr.combine_infix_all(
        operand_exprs, operator_expr));
  }

  // Take (left, right, operator) from the stack and create an InfixExpr.
  do_apply_infix(stack) {
    let [new_stack, left_expr, right_expr, operator_expr] = stack.pop_exprs(3);
    const new_expr = left_expr.combine_infix(right_expr, operator_expr);
    return new_stack.push_expr(new_expr);
  }

  // Similar to do_infix but joins two expressions with an English phrase
  // with Roman font and extra spacing (\quad).
  do_conjunction(stack, phrase, space_command = 'quad') {
    const [new_stack, left_expr, right_expr] = stack.pop_exprs(2);
    const new_expr = Expr.combine_with_conjunction(
      left_expr, right_expr,
      phrase.replaceAll('_', ' '),
      false, "\\" + space_command);
    return new_stack.push_expr(new_expr);
  }

  // Swap parts of an expression, if possible:
  //   - InfixExprs swap their left and right sides at the split_at_index operator.
  //   - Fractions (both "normal" and flex-mode inline) swap numerator and denominator.
  //   - TensorExprs swap their left and right indices.
  //   - SubscriptSuperscriptExpr swap their subscripts and superscripts.
  //   - PostfixExprs become PrefixExprs and vice-versa.
  do_swap_pieces(stack) {
    const [new_stack, expr] = stack.pop_exprs(1);
    let new_expr = null;
    if(expr.is_infix_expr())
      new_expr = expr.swap_sides_at(expr.split_at_index);
    else if(expr.is_command_expr_with(2, 'frac')) {
      // "Normal" fraction.
      new_expr = CommandExpr.frac(
        expr.operand_exprs[1],
        expr.operand_exprs[0]);
    }
    else if(expr.is_delimiter_expr() && expr.is_flex_inline_fraction()) {
      // Flex-mode inline fraction.
      new_expr = new DelimiterExpr(
        '.', '.',
        new InfixExpr(
          [expr.inner_expr.operand_exprs[1], expr.inner_expr.operand_exprs[0]],
          expr.inner_expr.operator_exprs),
        expr.fixed_size);
    }
    else if(expr.is_tensor_expr())
      new_expr = expr.swap_left_and_right();
    else if(expr.is_subscriptsuperscript_expr())
      new_expr = new SubscriptSuperscriptExpr(
        expr.base_expr, expr.superscript_expr, expr.subscript_expr);
    else if(expr.is_postfix_expr())
      new_expr = new PrefixExpr(expr.base_expr, expr.operator_expr);
    else if(expr.is_prefix_expr())
      new_expr = new PostfixExpr(expr.base_expr, expr.operator_expr);
    if(new_expr)
      return new_stack.push_expr(new_expr);
    else
      return this.error_flash_stack();
  }

  // Make a line break at the current split_at_index of the stack top InfixExpr.
  // Cycles between:
  //   - No line break at split_at_index operator
  //   - Line break after the split_at_index
  //   - Line break before the operator
  do_infix_linebreak(stack) {
    const [new_stack, infix_expr] = stack.pop_exprs(1);
    if(!infix_expr.is_infix_expr())
      return stack.type_error();
    const index_before = 2*infix_expr.split_at_index;
    const index_after = index_before+1;
    let new_expr;
    if(infix_expr.has_linebreak_at(index_after))
      new_expr = infix_expr.without_linebreak_at(index_after).with_linebreak_at(index_before);
    else if(infix_expr.has_linebreak_at(index_before))
      new_expr = infix_expr.without_linebreak_at(index_before);
    else
      new_expr = infix_expr.with_linebreak_at(index_after);
    return new_stack.push_expr(new_expr);
  }

  // Concatenate two Expr or Text items.  This is the basic concatenation action.
  // If 'autoparenthesize' is 'false', autoparenthesization is inhibited,
  // otherwise the behavior depends on the global settings.
  // (Default is to always autoparenthesize).
  do_concat(stack, autoparenthesize) {
    const [new_stack, left_item, right_item] = stack.pop_items(2);
    const no_parenthesize = autoparenthesize === 'false' ||
          !this.settings.autoparenthesize;
    if(left_item.is_expr_item() && right_item.is_expr_item())
      return new_stack.push_expr(
        left_item.expr.concatenate(right_item.expr, no_parenthesize));
    else if((left_item.is_text_item() && left_item.is_empty()) ||
            (right_item.is_text_item() && right_item.is_empty()))
      return stack.type_error();  // disallow concatenating separators
    else if((left_item.is_expr_item() || left_item.is_text_item()) &&
            (right_item.is_expr_item() || right_item.is_text_item()))
      return new_stack.push_item(
        TextItem.concatenate_items(left_item, right_item));
    else
      return stack.type_error();
  }

  // Combine a function name and its argument tuple into a FunctionCallExpr.
  // The arguments must already exist as a DelimiterExpr, e.g. (x,y).
  do_function_call(stack) {
    const [new_stack, fn_expr, args_expr] = stack.pop_exprs(2);
    if(args_expr.is_delimiter_expr())
      return new_stack.push_expr(
        new FunctionCallExpr(fn_expr, args_expr));
    else
      return stack.type_error();
  }

  do_prefix(stack, operator_text) {
    const [new_stack, base_expr] = stack.pop_exprs(1);
    const new_expr = new PrefixExpr(
      base_expr, Expr.text_or_command(operator_text));
    return new_stack.push_expr(new_expr);
  }

  // Shortcut for "prefix -", to make the keymap cleaner.
  // As a convenience, also convert \pm x <=> \mp x and -x => x.
  do_negate(stack) {
    const [new_stack, expr] = stack.pop_exprs(1);
    if(expr.is_prefix_expr()) {
      if(expr.is_unary_minus())  // -x => x
        return new_stack.push_expr(expr.base_expr);
      else if(expr.operator_text() === 'pm')
        return new_stack.push_expr(new PrefixExpr(expr.base_expr, new CommandExpr('mp')));
      else if(expr.operator_text() === 'mp')
        return new_stack.push_expr(new PrefixExpr(expr.base_expr, new CommandExpr('pm')));
      else if(expr.operator_text() === '+')  // +x => -x
        return new_stack.push_expr(PrefixExpr.unary_minus(expr.base_expr));
    }
    return this.do_prefix(stack, '-');
  }

  // Substitute the stack top expression into the first available placeholder marker in the
  // item second from top.  That (second) item can be either an ExprItem or TextItem.
  do_substitute_placeholder(stack) {
    const [new_stack, substitution_expr] = stack.pop_exprs(1);
    const [new_stack_2, item] = new_stack.pop_items(1);
    if(item.is_expr_item()) {
      const original_expr = item.expr;
      const placeholder_expr_path = original_expr
            .find_placeholder_expr_path();
      if(placeholder_expr_path !== null) {
        const new_expr = placeholder_expr_path
              .replace_selection(substitution_expr);
        return new_stack_2.push_expr(new_expr);
      }
    }
    else if(item.is_text_item()) {
      const new_text_item = item
            .try_substitute_placeholder(substitution_expr);
      if(new_text_item)
        return new_stack_2.push_item(new_text_item);
    }
    return stack.type_error();
  }

  // x y z => new_x, with expressions matching 'y' replaced by 'z'.
  do_substitute(stack) {
    const [new_stack, expr, search_expr, substitution_expr] = stack.pop_exprs(3);
    const result_expr = expr.substitute(search_expr, substitution_expr);
    // NOTE: flatten() is to flatten out InfixExprs when substituting one
    // infix expression into another (so we don't get a nested x+{y-z}).
    return new_stack.push_expr(result_expr.flatten());
  }

  // Extract either the left or right side of an expression.
  //   - InfixExpr yields the part to the left or right of the split_at_index point.
  //   - CommandExpr \frac yields the numerator or denominator of the fraction.
  //   - Flex-mode inline fractions (empty delimiter infix with '/' operator)
  //     also yield their numerator or denominator.
  //   - PrefixExpr/PostfixExpr yields the operator or base expression (undocumented).
  do_extract_side(stack, which_side) {
    const [new_stack, expr] = stack.pop_exprs(1);
    let extracted_expr = null;
    if(expr.is_infix_expr())
      extracted_expr = expr.extract_side_at(expr.split_at_index, which_side);
    else if(expr.is_command_expr_with(2, 'frac'))
      extracted_expr = expr.operand_exprs[which_side === 'right' ? 1 : 0];
    else if(expr.is_delimiter_expr() && expr.is_flex_inline_fraction())
      extracted_expr = expr.inner_expr.operand_exprs[which_side === 'right' ? 1 : 0];
    else if(expr.is_prefix_expr())
      extracted_expr = which_side === 'right' ? expr.base_expr : expr.operator_expr;
    else if(expr.is_postfix_expr())
      extracted_expr = which_side === 'right' ? expr.operator_expr : expr.base_expr;
    else
      return stack.type_error();
    return new_stack.push_expr(extracted_expr);
  }

  // Attempt to "negate" a comparison operator like '=' (resulting in \neq).
  // If the operator is already negated, the negation is removed if possible.
  // Using this command on an InfixExpr will try to negate the operator
  // at its split_at_index point.
  do_negate_comparison(stack) {
    const [new_stack, expr] = stack.pop_exprs(1);
    const negated_expr = expr.as_logical_negation();
    if(negated_expr)
      return new_stack.push_expr(negated_expr);
    else
      return stack.type_error();
  }

  // For an equation or relational expression like x^2 + x < 3,
  // subtract the right hand side from the left, leaving x^2 + x - 3 < 0.
  // If the expression is not an equation, it's left alone.
  // If 'drop_rhs'==='true', leave out the "< 0" part.
  do_all_on_left(stack, drop_rhs = null) {
    const [new_stack, expr] = stack.pop_exprs(1);
    if(!expr.is_infix_expr())
      return stack;
    let relation_index = null;
    let relational_op_expr = null;
    let more_than_one_relational_op = false;
    for(const [i, operator_expr] of expr.operator_exprs.entries()) {
      if(['=', '<', '>', 'ne', 'le', 'ge'
         ].includes(expr.operator_text_at(i))) {
        if(relation_index === null) {
          relation_index = i;
          relational_op_expr = operator_expr;
        }
        else more_than_one_relational_op = true;
      }
    }
    if(more_than_one_relational_op || relation_index === null)
      return stack;
    const lhs = expr.extract_side_at(relation_index, 'left');
    const rhs = expr.extract_side_at(relation_index, 'right');
    if(rhs.is_text_expr_with('0')) {
      // Already in the form x=0.
      if(drop_rhs === 'true')
        return new_stack.push_expr(lhs);
      else
        return stack;
    }
    const new_lhs = lhs.combine_infix(rhs, new TextExpr('-'));
    const new_expr = (drop_rhs === 'true') ?
          new_lhs :
          new_lhs.combine_infix(TextExpr.integer(0), relational_op_expr);
    return new_stack.push_expr(new_expr);
  }

  // Take apart an Expr and put all its elements on the stack.
  do_dissolve(stack) {
    const [new_stack, expr] = stack.pop_exprs(1);
    return new_stack.push_all_exprs(expr.dissolve());
  }

  do_start_text_entry(stack, text_entry_mode, initial_text) {
    // conjunction_entry mode needs two expressions on the stack beforehand
    // (the two expressions to be combined with the inputted text).
    // TODO: maybe allow joining text items with conjunction text this way
    if(text_entry_mode === 'conjunction_entry' && !stack.check_exprs(2))
      return this.error_flash_stack();
    // tag_entry and label_entry modes need an expression or text item
    // to which will be attached the tag or label.
    if(['tag_entry', 'label_entry'].includes(text_entry_mode) &&
       !(stack.check(1) &&
         ['expr', 'text'].includes(stack.peek(1).item_type())))
      return this.error_flash_stack();
    this.text_entry = new TextEntryState(text_entry_mode, initial_text);
    this.switch_to_mode(text_entry_mode);
    this.suppress_undo();
    return stack;
  }

  do_cancel_text_entry(stack) {
    this.suppress_undo();
    return this._cancel_text_entry(stack);
  }

  _cancel_text_entry(stack) {
    const edited_item = this.text_entry?.edited_item;
    this.text_entry = null;
    if(edited_item)
      return stack.push_item(edited_item);
    else
      return stack;
  }

  do_text_entry_move_cursor(stack, move_type) {
    this.suppress_undo();
    this.switch_to_mode(this.mode);
    this.text_entry.move(move_type);
    return stack;
  }

  do_append_text_entry(stack) {
    const key = this.last_keypress;
    this.suppress_undo();
    this.switch_to_mode(this.mode);
    if(key.length === 1) {
      if(this.text_entry.mode === 'latex_entry') {
        // Disallow characters that are invalid as part of a LaTeX command.
        // Technically, commands like \$ should be allowed here, but those are all
        // accessible by their own keybindings already.  So only alphabetic characters
        // are allowed in latex entry mode.
        if(!/^[a-zA-Z]$/.test(key))
          return this.error_flash_stack();
      }
      else if(this.text_entry.mode === 'algebraic_entry' &&
              key === "\\" && this.text_entry.is_empty()) {
        // Switch from algebraic_entry -> latex_entry
        // when entering as '\' as the first character.
        return this.do_start_text_entry(stack, 'latex_entry', '');
      }
      else if(this.text_entry.mode === 'algebraic_entry' &&
              key === "%" && this.text_entry.is_empty()) {
        // algebraic_entry -> chemical formula entry (mhchem).
        return this.do_start_text_entry(stack, 'chemical_entry', '');
      }
      this.text_entry.insert(key);
    }
    return stack;
  }

  // If new_mode_when_empty is provided, switch to that mode if this
  // backspace was done while the text field is empty.  This is currently
  // used to switch back from latex entry mode to normal algebraic entry mode.
  // 'backspace_type' can be 'backspace' or 'delete'.
  do_text_entry_backspace(stack, backspace_type, new_mode_when_empty) {
    if(this.text_entry.is_empty()) {
      // Everything has been deleted; cancel text entry.
      // Note that when cancelling via backspace this way, even if
      // there was a text_entry_edited_item, it's discarded.
      this._cancel_text_entry(stack);
      if(new_mode_when_empty) {
        this.text_entry = new TextEntryState(new_mode_when_empty, '');
        this.switch_to_mode(new_mode_when_empty);
      }
      return stack;
    }
    else {
      if(backspace_type === 'backspace')
        this.text_entry.backspace();
      else if(backspace_type === 'delete')
        this.text_entry.do_delete();
      this.switch_to_mode(this.mode);
    }
    this.suppress_undo();
    return stack;
  }

  do_finish_text_entry(stack, textstyle) {
    if(!this.text_entry)
      return stack;  // shouldn't happen
    // See TextInputState.finish_text_entry().
    const result = this.text_entry
          .finish_text_entry(stack, textstyle);
    if(!result) {
      // Cancel text entry, don't push anything.
      // This happens when a blank line is entered.
      this.suppress_undo();
      return stack;
    }
    if(result.error) {
      // Display the error and stay in the editor.
      this.report_error(result.error);
      this.suppress_undo();
      this.switch_to_mode(this.mode);
      this.error_flash_stack();
      return stack;
    }
    const result_item = result.item ??
          (result.expr ?
           new ExprItem(
             result.expr,
             null /* no tag */,
             this.text_entry.current_text /* source_string  */)
           : null);
    if(!result_item)  // shouldn't happen, silently ignore
      return stack;
    // Success, reset the text entry state and push the result.
    // Items may have been consumed from the stack so use the returned
    // new_stack if there is one.
    this._cancel_text_entry(stack);
    return (result.new_stack ?? stack)
      .push_item(result_item);
    
    // if(this.text_entry.is_empty() &&
    //    !(textstyle === 'tag' || textstyle === 'tag_with_parentheses'))
    //   return this._cancel_text_entry(stack);
    // const text = this.text_entry.current_text;
    // const trimmed_text = text.trim();  // will be recorded as item.source_string
    // if(textstyle === 'text' || textstyle === 'heading') {
    //   // Text entry mode - create TextItems.
    //   let item;
    //   try {
    //     item = TextItem.parse_string(trimmed_text);
    //   }
    //   catch(e) {
    //     // TODO: improve error reporting
    //     this.report_error('Syntax error');
    //   }
    //   if(item) {
    //     if(textstyle === 'heading') item.is_heading = true;
    //     this._cancel_text_entry(stack);
    //     return stack.push_item(item);
    //   }
    //   else {
    //     this.suppress_undo();
    //     this.switch_to_mode(this.mode);
    //     this.error_flash_stack();
    //     return stack;
    //   }
    // }
    // // Other cases here create ExprItems.
    // let new_expr = null;
    // if(textstyle === 'roman_text')
    //   new_expr = Expr.roman_text_to_expr(text);
    // else if(textstyle === 'operatorname') {
    //   // Similar to 'roman_text' but filter out anything but alphanumeric characters,
    //   // spaces and dashes for use inside \operatorname{...}.
    //   // Currently in KaTeX, spaces need to be explicitly converted to \, inside \operatorname.
    //   const sanitized_text = text
    //         .replaceAll(/[^a-zA-Z0-9- ]/g, '')
    //         .replaceAll(' ', "\\,");
    //   new_expr = new CommandExpr('operatorname', [new TextExpr(sanitized_text)]);
    //   // TODO: detect built-in operator names like 'sin' and convert them to \sin instead
    //   // of \operatorname{sin}.
    //   // TODO: maybe handle empty sanitized_text specially
    // }
    // else if(textstyle === 'latex') {
    //   // NOTE: do_append_text_entry should only allow alphabetic characters through,
    //   // so no real need to do sanitization here.
    //   new_expr = new CommandExpr(trimmed_text);
    // }
    // else if(textstyle === 'latex_unary') {
    //   // Create a LaTeX command with one argument from the stack.
    //   // This is invoked by Shift+Enter from latex entry mode, so there
    //   // was no opportunity to verify there was one expression on the stack
    //   // beforehand.  This is checked for explicitly here instead and the
    //   // updated stack with the argument expression removed and the new
    //   // command expression pushed is returned directly.
    //   if(stack.check_exprs(1)) {
    //     const [new_stack, argument_expr] = stack.pop_exprs(1);
    //     new_expr = new CommandExpr(trimmed_text, [argument_expr]);
    //     this._cancel_text_entry(new_stack);
    //     return new_stack.push_expr(new_expr);
    //   }
    //   else {
    //     this.suppress_undo();
    //     this.switch_to_mode(this.mode);
    //     this.error_flash_stack();
    //     return;
    //   }
    // }
    // else if(textstyle === 'latex_infix') {
    //   // Combine x,y from the stack into an InfixExpr with the LaTeX command
    //   // as the infix operator.  Like with 'latex_unary', we need to explicitly
    //   // check for two expressions on the stack.
    //   if(stack.check_exprs(2)) {
    //     const [new_stack, left_expr, right_expr] = stack.pop_exprs(2);
    //     new_expr = left_expr.combine_infix(
    //       right_expr, new CommandExpr(trimmed_text));
    //     this._cancel_text_entry(new_stack);
    //     return new_stack.push_expr(new_expr);
    //   }
    //   else {
    //     this.suppress_undo();
    //     this.switch_to_mode(this.mode);
    //     this.error_flash_stack();
    //     return;
    //   }
    // }
    // else if(textstyle === 'conjunction' ||
    //         textstyle === 'bold_conjunction') {
    //   const [new_stack, left_expr, right_expr] = stack.pop_exprs(2);
    //   new_expr = Expr.combine_with_conjunction(
    //     left_expr, right_expr,
    //     trimmed_text, textstyle === 'bold_conjunction');
    //   this._cancel_text_entry(new_stack);
    //   return new_stack.push_expr(new_expr);
    // }
    // else if(textstyle === 'tag' ||
    //         textstyle === 'tag_with_parentheses') {
    //   const [new_stack, item] = stack.pop_items(1);
    //   const new_item = item.with_tag(
    //     trimmed_text.length === 0 ? null :
    //       textstyle === 'tag_with_parentheses' ?
    //       ['(', trimmed_text, ')'].join('') : trimmed_text);
    //   this._cancel_text_entry(new_stack);
    //   return new_stack.push_item(new_item);
    // }
    // else if(textstyle === 'label' ||
    //         textstyle === 'bold_label') {
    //   // TODO: allow adding labels to TextItems as well as ExprItems
    //   const [new_stack, expr] = stack.pop_exprs(1);
    //   const labelled_expr = new SequenceExpr([
    //     new CommandExpr(
    //       textstyle === 'bold_label' ? 'textbf' : 'text',
    //       [new TextExpr(LatexEmitter.latex_text_escape(
    //         // A trailing ':' is always added automatically;
    //         // if the user entered one manually, clip it off first.
    //         trimmed_text.replace(/:\s*$/, '') + ':'))]),
    //     new CommandExpr('enspace'),  // \enspace looks "better" than a plain space
    //     expr]);
    //   this._cancel_text_entry(new_stack);
    //   return new_stack.push_expr(labelled_expr);
    // }
    // else if(textstyle === 'mhchem_formula' ||
    //         textstyle === 'mhchem_unit') {
    //   new_expr = new CommandExpr(
    //     textstyle === 'mhchem_unit' ? 'pu' : 'ce',
    //     [new TextExpr(trimmed_text)]);
    // }
    // else {
    //   // Default: assume textstyle === 'algebraic'
    //   try {
    //     new_expr = ExprParser.parse_string(text);
    //   }
    //   catch(e) {
    //     // TODO: special ParserError exception classes,
    //     // re-throw other errors.
    //     this.report_error('Syntax error');
    //   }
    //   if(!new_expr) {
    //     this.suppress_undo();
    //     this.switch_to_mode(this.mode);
    //     this.error_flash_stack();
    //     return;
    //   }
    // }
    // this._cancel_text_entry(stack);
    // return stack.push_item(new ExprItem(
    //   new_expr,
    //   null /* no tag */,
    //   text /* source_string */));
  }

  // Start text entry mode using the item on the stack top.
  // Because the minieditor is so limited, only these cases are allowed:
  //   - Items with the original source_string available (i.e. if it was created
  //     with the minieditor to begin with, and not combined with anything yet).
  //     For TextItems, the minieditor will be started in text-entry mode.
  //   - ExprItems that are only a simple CommandExpr with a no-argument LaTeX command;
  //     in this case the minieditor will start directly in LaTeX-entry mode
  //     (or math-entry mode for special cases like \&).
  //   - ExprItems that represent a simple text string like '123' or 'xyz'.
  //   - ExprItems that represent \mathrm{x} where x is a simple string like '123' or 'xyz'
  //     (this is to allow expressions created via Shift+Enter in the minieditor to be editable).
  //   - ExprItems that represent \operatorname{x}.
  do_edit_item(stack) {
    const [new_stack, item] = stack.pop_items(1);
    let is_editable = true;  // set to false if it turns out to be uneditable
    if(item.is_text_item()) {
      if(item.source_string)
        this.do_start_text_entry(new_stack, 'text_entry', item.source_string);
      else is_editable = false;
    }
    else if(item.is_expr_item()) {
      const expr = item.expr;
      if(expr.is_command_expr_with(0) && expr.is_special_latex_command()) {
        // "Special" LaTeX command like \&.  These use algebraic_entry mode with
        // the underlying escaped character (without the \).
        this.do_start_text_entry(new_stack, 'algebraic_entry', expr.command_name);
      }
      else if(expr.is_command_expr_with(0)) {
        // LaTeX command with no arguments, e.g. \circledast
        // These use latex_entry mode with the command name.
        this.do_start_text_entry(new_stack, 'latex_entry', expr.command_name);
      }
      else {
        // Anything else.  Note that an empty item.source_string ('') can be used
        // to inhibit editing, even for things like TextExpr that would normally
        // be editable.  This is used currently to prevent editing of pasted
        // LaTeX code (via [Tab][V]) since the minieditor probably won't be able
        // to parse it.
        let s = item.source_string;
        if(s === '')
          is_editable = false;
        else {
          s ??= expr.as_editable_string();
          if(s) this.do_start_text_entry(new_stack, 'algebraic_entry', s);
          else is_editable = false;
        }
      }
    }
    else is_editable = false;  // CodeItem, etc.
    if(is_editable) {
      this.text_entry.edited_item = item;
      return new_stack;
    }
    else
      return this.error_flash_stack();
  }

  // Dissect mode commands:
  //
  // When in 'dissect' mode, subexpressions of the stack top can be selected and
  // operated upon.  Changing the selection does not modify the actual Expr; instead
  // it generates new ExprItems with the updated 'selected_expr_path'.  This is a
  // property of the ExprItem, not the Expr, so dissect mode commands have to explicitly
  // manipulate the ExprItem instances (rather than using push_expr()).  This is
  // mostly abstracted into _do_dissect_operation() below.

  do_start_dissect_mode(stack) {
    const [new_stack, expr] = stack.pop_exprs(1);
    // The expression to be 'dissected' must have subexpressions or it's an error.
    if(expr.has_subexpressions()) {
      this.switch_to_mode('dissect');
      this.suppress_undo();
      this.dissect_mode_initial_expr = expr;
      // Build a new ExprItem with a default initial selection.
      const new_item = new ExprItem(
        expr,
        null /* tag */,
        null /* source_string - discard */,
        new ExprPath(expr, [0]));
      return new_stack.push_item(new_item);
    }
    else
      return this.error_flash_stack();
  }

  do_cancel_dissect_mode(stack) {
    const [new_stack, ] = stack.pop_exprs(1);  // the expr is discarded
    this.suppress_undo();
    const original_expr = this.dissect_mode_initial_expr;
    this.dissect_mode_initial_expr = null;
    return new_stack.push_item(
      new ExprItem(original_expr, null, null, null));
  }

  // Accept any changes that have been done while in dissect mode
  // and exit the mode.
  // NOTE: Can't currently modify the active expression, so this is not needed yet.
  // If this is implemented, make sure that if the expression has not actually been
  // modified, undo is suppressed for this action.  Only log an undo if there has been
  // a change.
  /*    do_finish_dissect_mode(stack) {
        const [new_stack, expr] = stack.pop_exprs(1);
        this.dissect_undo_stack = null;
        // A new ExprItem needs to be constructed in order to remove
        // the existing ExprPath selection.
        return new_stack.push_item(new ExprItem(expr, null, null, null));
        }     */

  // Descend into a subexpression, if possible.
  // The new selection will point at the first (index=0) subexpression
  // of the current selection.
  do_dissect_descend(stack) {
    return this._do_dissect_operation(stack, expr_path => {
      const subexpr = expr_path.selected_expr();
      if(subexpr.has_subexpressions())
        return expr_path.descend(0);
      else
        return expr_path;
    });
  }

  // Ascend to the parent of the current selection(s), if possible.
  do_dissect_ascend(stack) {
    return this._do_dissect_operation(stack, expr_path => {
      // For consistency, do not allow ascending to the "top level" Expr
      // (the one actually on the stack).  This would be technically OK, but
      // of limited use and inconsistent with the usual UI (where we immediately
      // select the first subexpression of the stack top upon starting dissect mode).
      if(expr_path.depth() <= 1)
        return expr_path;
      else
        return expr_path.ascend();
    });
  }

  // Move the selection left or right within its parent Expr.
  do_dissect_move_selection(stack, direction) {
    return this._do_dissect_operation(
      stack,
      expr_path => expr_path.move(direction));
  }

  // Replace the stack top with an "extracted" version where the selected
  // subexpression is replaced with a placeholder.  The extracted subexpression
  // is then put on the stack top, unless 'trim' is given, in which case only
  // the original expression with placeholder is left on the stack.
  // This command also exits dissect mode.
  do_dissect_extract_selection(stack, trim) {
    const [new_stack, item] = stack.pop_items(1);
    if(!item.is_expr_item())
      stack.type_error();
    const expr_path = item.selected_expr_path;
    const expr_with_placeholder = expr_path.extract_selection();
    const extracted_expr = expr_path.selected_expr();
    if(trim === 'trim')
      return new_stack.push_expr(expr_with_placeholder);
    else
      return new_stack.push_all_exprs([expr_with_placeholder, extracted_expr]);
  }

  // Same as do_dissect_extract_selection, but the original expression
  // is left unmodified (no placeholder replacement).
  // If 'trim' is given, the original expression is removed from the stack,
  // leaving only the selected subexpression.
  do_dissect_copy_selection(stack, trim) {
    const [new_stack, item] = stack.pop_items(1);
    if(!item.is_expr_item())
      stack.type_error();
    const expr_path = item.selected_expr_path;
    const extracted_expr = expr_path.selected_expr();
    if(trim === 'trim')
      return new_stack.push_expr(extracted_expr);
    else
      return new_stack.push_all_exprs([expr_path.expr, extracted_expr]);
  }

  // This abstracts out dissect mode operations.  The given function fn()
  // takes the existing ExprPath, and should return the new ExprPath,
  // or null if the operation is considered an error.
  _do_dissect_operation(stack, fn) {
    const [new_stack, item] = stack.pop_items(1);
    if(!item.is_expr_item())
      stack.type_error();
    this.switch_to_mode(this.mode);
    const expr_path = item.selected_expr_path;
    const new_expr_path = fn(expr_path);
    if(new_expr_path) {
      this.suppress_undo();
      const new_expr_item = new ExprItem(
        new_expr_path.expr, null, null, new_expr_path);
      return new_stack.push_item(new_expr_item);
    }
    else
      return this.error_flash_stack();
  }

  do_toggle_is_heading(stack) {
    let [new_stack, item] = stack.pop_items(1);
    if(item.is_expr_item()) {
      // Implicitly turn ExprItems into TextItems.
      item = TextItem.from_expr(item.expr);
    }
    if(item.is_text_item()) {
      // Special case: don't allow empty TextItems to be changed this way.
      // See the comment in TextItem.is_empty().
      if(item.is_empty())
        return this.error_flash_stack();
      item = item.clone();
      item.is_heading = !item.is_heading;
      return new_stack.push_item(item);
    }
    else
      this.error_flash_stack();
  }

  // TODO: optional argument to specify export vs. display mode in to_latex()
  do_extract_latex_source(stack) {
    const latex_source = stack.peek().to_latex(true /* export mode */);
    return stack.push_item(new CodeItem('latex', latex_source));
  }

  do_delimiters(stack, left, right) {
    const [new_stack, inner_expr] = stack.pop_exprs(1);
    // Special case: if the stack top is already a DelimiterExpr with "blank" delimiters
    // we can just rebuild a new DelimiterExpr with the specified delimiters instead,
    // without wrapping it in another DelimiterExpr.
    if(inner_expr.is_delimiter_expr() && inner_expr.is_blank_delimiters())
      return new_stack.push_expr(new DelimiterExpr(
        left, right, inner_expr.inner_expr));
    else {
      // The usual case.
      return new_stack.push_expr(
        new DelimiterExpr(left, right, inner_expr));
    }
  }

  // Wrap stack top in parentheses if it's not already in delimiters.
  do_parenthesize(stack, left_type = '(', right_type = ')') {
    let [new_stack, expr] = stack.pop_exprs(1);
    const new_expr = DelimiterExpr
          .parenthesize_if_not_already(expr, left_type, right_type);
    return new_stack.push_expr(new_expr);
  }

  // If expr_count_string is provided, exactly that many expressions from the stack
  // are autoparenthesized.  If any of them is not actually an ExprItem, nothing is done.
  do_autoparenthesize(stack, expr_count_string = '1') {
    const expr_count = parseInt(expr_count_string);
    const [new_stack, ...items] = stack.pop_items(expr_count);
    if(this.settings.autoparenthesize &&
       items.every(item => item.is_expr_item()))
      return new_stack.push_all_exprs(
        items.map(item => DelimiterExpr.autoparenthesize(item.expr)));
    else
      return stack;
  }

  // Parenthesize an expression if needed, assuming it's going to be the argument
  // to a function like sin(x).  See DelimiterExpr.parenthesize_for_argument().
  do_parenthesize_argument(stack) {
    const [new_stack, expr] = stack.pop_exprs(1);
    return new_stack.push_expr(
      DelimiterExpr.parenthesize_for_argument(expr));
  }

  // Combine command name and arguments from the stack into a CommandExpr.
  // \frac x y -> \frac{x}{y}
  do_apply_operator(stack, arg_count_string) {
    const arg_count = parseInt(arg_count_string);
    const [new_stack, command_expr, ...operand_exprs] = stack.pop_exprs(arg_count+1);
    if(command_expr.is_command_expr_with(0))
      return new_stack.push_expr(
        new CommandExpr(command_expr.command_name, operand_exprs));
    else
      return this.error_flash_stack();
  }

  do_toggle_popup(stack, mode_string) {
    // Special case: "toggling" the help while helptext is docked will undock it
    // but not put it back as a popup.
    if(mode_string === 'help' && this.settings.dock_helptext) {
      this.settings.dock_helptext = false;
      mode_string = null;
    }
    this.settings.popup_mode =
      (this.settings.popup_mode === mode_string) ? null : mode_string;
    this.app_component.state.file_manager.save_settings(this.settings);
    this.app_component.apply_layout_to_dom();
    this.suppress_undo();
  }

  // Set various configuration options.
  do_config(stack, config_option, value) {
    let settings = this.settings;
    let layout = settings.layout;
    let full_refresh_needed = false;  // set to true if everything needs to be re-rendered afterwards
    let scratch, scratch2;
    const logic = (val, s) =>
          s === 'on' ? true : s === 'toggle' ? !val : false;
    switch(config_option) {
    case 'zoom_factor':
    case 'helptext_zoom_factor':
      scratch = this._get_prefix_argument(1, -1);
      scratch2 = layout[config_option] || 0;  // new zoom exponent
      if((this.prefix_argument !== null && scratch <= 0) /* [*] or [0] prefix arg */ ||
         value === 'reset')
        scratch2 = 0;
      else if(value === 'decrease') scratch2 -= scratch;
      else scratch2 += scratch;
      // Limit zoom percentage to around 2% ... 10000%
      layout[config_option] = scratch2 = Math.max(Math.min(scratch2, 80), -80);
      this.notify([
        config_option === 'helptext_zoom_factor' ? 'User guide zoom: ' : 'Zoom level: ',
        scratch2 > 0 ? '+' : '', scratch2.toString()
      ].join(''));
      break;
    case 'math_align':
      scratch = value === 'document' ?
        layout.document_math_alignment : layout.stack_math_alignment;
      if(scratch === 'left') scratch = 'center';
      else if(scratch === 'center') scratch = 'right';
      else scratch = 'left';
      if(value === 'document')
        layout.document_math_alignment = scratch;
      else layout.stack_math_alignment = scratch;
      full_refresh_needed = true;
      this.notify(
        (value === 'document' ? 'Document' : 'Stack') +
          ' alignment: ' + scratch);
      break;
    case 'inline_math':
      layout.inline_math = logic(layout.inline_math, value);
      full_refresh_needed = true;
      this.notify("Inline math display " + (layout.inline_math ? "on" : "off"));
      break;
    case 'mode_indicator':
      settings.show_mode_indicator = logic(settings.show_mode_indicator, value);
      this.notify("Mode indicator " +
                  (settings.show_mode_indicator ? "enabled" : "disabled"));
      break;
    case 'hide_mouse_cursor':
      settings.hide_mouse_cursor = logic(settings.hide_mouse_cursor, value);
      this.notify("Mouse cursor now " +
                  (settings.hide_mouse_cursor ? "hidden" : "visible"));
      break;
    case 'outline_stack_items':
      settings.outline_stack_items = logic(settings.outline_stack_items, value);
      this.notify("Stack item outlining " +
                  (settings.outline_stack_items ? "on" : "off"));
      break;
    case 'outline_document_items':
      settings.outline_document_items = logic(settings.outline_document_items, value);
      this.notify("Document item outlining " +
                  (settings.outline_document_items ? "on" : "off"));
      break;
    case 'stack_side':
      layout.stack_side = value;
      break;
    case 'stack_split':
      // prefix argument:
      //   none:    50%
      //   0..9:    0% to 90%
      //   *:       100%
      //   11..99:  11% to 99%
      scratch = this._get_prefix_argument(5, 10);
      if(scratch <= 10) scratch *= 10;
      if(scratch > 100) scratch = 100;
      layout.stack_split = scratch;
      this.notify("Stack split set to " + scratch.toString() + "%");
      break;
    case 'inverse_video':
      settings.filter = settings.filter === 'inverse_video' ? null : 'inverse_video';
      break;
    case 'sepia':
      settings.filter = settings.filter === 'sepia' ? null : 'sepia';
      this.notify("Sepia filter " + (settings.filter === 'sepia' ? "on" : "off"));
      break;
    case 'eink_mode':
      settings.filter = settings.filter === 'eink' ? null : 'eink';
      this.notify("E-ink mode " + (settings.filter === 'eink' ? "on" : "off"));
      break;
    case 'dock_helptext':
      settings.popup_mode = null;  // close help popup
      settings.dock_helptext = (value === 'on');
      break;
    case 'autoparenthesize':
      settings.autoparenthesize = logic(settings.autoparenthesize, value);
      this.notify("Autoparenthesize " + (settings.autoparenthesize ? "on" : "off"));
      break;
    case 'reset_layout':
      settings.reset();
      full_refresh_needed = true;
      this.notify("Configuration reset to default");
      break;
    case 'reload_page':
      window.location.reload();
      break;
    case 'debug_mode':
      settings.debug_mode = logic(settings.debug_mode, value);
      this.notify("Debug mode " + (settings.debug_mode ? "on" : "off"));
      break;
    default:
      break;
    }
    this.suppress_undo();
    this.app_component.state.file_manager.save_settings(this.settings);
    this.app_component.apply_layout_to_dom();
    if(full_refresh_needed) {
      // All displayed ItemComponents need to be re-rendered.
      this.update_document(this.app_state.document.clone_all_items());
      return stack.clone_all_items();
    }
  }

  do_fullscreen(stack, on_or_off) {
    if(on_or_off === 'off') {
      if(document.fullscreenElement)
        document.exitFullscreen();
    }
    else
      document.getElementsByTagName('html')[0].requestFullscreen();
    this.suppress_undo();
    return stack;
  }

  // item1, item2, ... => [item1, item2, ...]
  // column_count is optional; if omitted, the prefix argument is used.
  do_matrix_row(stack, matrix_type, column_count) {
    const expr_count = column_count ?
          parseInt(column_count) :
          this._get_prefix_argument(0, stack.depth());
    if(expr_count <= 0)
      return this.error_flash_stack();
    const [new_stack, ...exprs] = stack.pop_exprs(expr_count);
    const matrix_expr = new ArrayExpr(
      (matrix_type || 'bmatrix'), 1, expr_count, [exprs]);
    return new_stack.push_expr(matrix_expr);
  }

  // Start building a NxM matrix from the stack.
  // N must be provided as a prefix argument, e.g.: [|][3][x]
  // This switches to build_matrix mode which then expects another
  // prefix argument for the column count (M).  A final matrix-type key like
  // [ then creates the matrix with N*M items from the stack.
  do_matrix_build(stack) {
    const row_count = this._require_prefix_argument(false);
    this.matrix_row_count = row_count;  // save for do_finish_build_matrix()
    this.switch_to_mode('build_matrix');
    return stack;
  }

  do_finish_build_matrix(stack, matrix_type) {
    const column_count = this._require_prefix_argument(false);
    const row_count = this.matrix_row_count;
    const [new_stack, ...exprs] = stack.pop_exprs(column_count*row_count);
    // Arrange 'exprs' from the stack into a row*column array of arrays.
    const element_exprs = [];
    for(let row = 0; row < row_count; row++)
      element_exprs.push(exprs.slice(row*column_count, (row+1)*column_count));
    const matrix_expr = new ArrayExpr(
      matrix_type, row_count, column_count, element_exprs);
    return new_stack.push_expr(matrix_expr);
  }

  // Start a command to swap two array rows (doesn't have to be a matrix).
  // This works similarly to do_build_matrix(), but instead of taking a full
  // prefix argument for the 2nd row index, it swaps immediately as soon as
  // a single digit (or *) is pressed.  Therefore, only rows 1-9 can be specified
  // as the second row index to swap.
  do_start_swap_rows(stack) {
    const [_, array_expr] = stack.pop_arrays(1);
    const row_index = this._get_prefix_argument(1, array_expr.row_count);
    // Reuse (abuse) this.matrix_row_count from do_matrix_build()
    // to store the initial row index.
    this.matrix_row_count = row_index;
    this.prefix_argument ??= 1;  // show 'swap rows(1)' if no prefix argument was given
    this.preserve_prefix_argument = true;  // show 'swap rows(n)' after we switch modes here
    this.switch_to_mode('swap_rows');
    return stack;  // keep array on stack
  }

  // This handles, e.g., the [3] in: [|][2][w][3]
  do_finish_swap_rows(stack) {
    const key = this.last_keypress;
    const [new_stack, array_expr] = stack.pop_arrays(1);
    const row_index_1 = this.matrix_row_count;  // from previous do_start_swap_rows()
    const row_index_2 = key === '*' ? array_expr.row_count : parseInt(key);
    if(row_index_1 >= 1 && row_index_1 <= array_expr.row_count &&
       row_index_2 >= 1 && row_index_2 <= array_expr.row_count) {
      const new_array_expr = array_expr.swap_rows(row_index_1-1, row_index_2-1);
      return new_stack.push_expr(new_array_expr);
    }
    else
      return stack.type_error();
  }

  // Stack N ArrayExprs together (default=2).
  // direction:
  //   'vertical': Stack vertically; arrays must have the same number of columns.
  //   'horizontal': Stack horizontally; arrays must have the same number of rows.
  // The result will have the same bracket type as the first array.
  do_stack_arrays(stack, direction) {
    const array_count = this._get_prefix_argument(2, stack.depth());
    if(array_count < 1) return stack;
    const [new_stack, ...arrays] = stack.pop_arrays(array_count);
    let new_array = arrays[0];
    for(let i = 1; i < array_count; i++) {
      if(direction === 'vertical')
        new_array = ArrayExpr.vstack_arrays(new_array, arrays[i]);
      else
        new_array = ArrayExpr.hstack_arrays(new_array, arrays[i]);
      if(!new_array)
        return stack.type_error();
    }
    return new_stack.push_expr(new_array);
  }

  // Split an ArrayExpr into its component rows and put them on the stack.
  do_split_array(stack) {
    const [new_stack, array_expr] = stack.pop_arrays(1);
    return new_stack.push_all_exprs(array_expr.split_rows());
  }

  do_insert_matrix_ellipses(stack) {
    const [new_stack, matrix_expr] = stack.pop_matrices(1);
    return new_stack.push_expr(matrix_expr.with_ellipses());
  }

  do_transpose_matrix(stack) {
    const [new_stack, expr] = stack.pop_exprs(1);
    if(expr.is_matrix_expr()) {
      // Transpose a matrix "literal" directly.
      return new_stack.push_expr(expr.transposed());
    }
    else {
      // Put a transpose symbol on a generic expression.
      const new_expr = expr.with_superscript(
        FontExpr.roman_text('T'),
        this.settings.autoparenthesize);
      return new_stack.push_expr(new_expr);
    }
  }

  // Change a matrix bracket type, e.g. to 'pmatrix'.
  do_change_matrix_type(stack, new_type) {
    const [new_stack, matrix_expr] = stack.pop_matrices(1);
    return new_stack.push_expr(matrix_expr.with_array_type(new_type));
  }

  // is_row_or_column: 'row', 'column'
  // separator_type: 'solid' or 'dashed'
  do_array_separator(stack, is_row_or_column, separator_type) {
    const [new_stack, matrix_expr] = stack.pop_matrices(1);
    const is_column = is_row_or_column === 'column';
    // NOTE: prefix argument of * indicates the final row or column of the matrix
    const size = is_column ? matrix_expr.column_count : matrix_expr.row_count;
    const index = this._get_prefix_argument(1, null);
    if(index !== null && (index < 1 || index > size-1))
      return this.error_flash_stack();
    else return new_stack.push_expr(
      matrix_expr.with_separator(
        is_column,
        index === null ? null : index-1,
        separator_type, true));
  }

  do_align(stack, align_type) {
    // NOTE: If align_type = 'cases' or 'rcases', align on ':' infix
    // if there is one, and then remove the infix.
    const expr_count = this._get_prefix_argument(0, stack.depth());
    if(expr_count <= 0)
      return this.error_flash_stack();
    const [new_stack, ...exprs] = stack.pop_exprs(expr_count);
    let split_mode;
    switch(align_type) {
    case 'gathered': case 'gather': split_mode = 'none'; break;
    case 'cases': case 'rcases': split_mode = 'colon'; break;
    case 'cases_if': split_mode = 'colon_if'; align_type = 'cases'; break;
    case 'rcases_if': split_mode = 'colon_if'; align_type = 'rcases'; break;
    default: split_mode = 'infix'; break;
    }
    const element_exprs = ArrayExpr.split_elements(exprs, split_mode)
    return new_stack.push_expr(
      new ArrayExpr(
        align_type,
        element_exprs.length,
        element_exprs[0].length,
        element_exprs));
  }

  // Take [x_1,...,x_n] from the stack (where n is the prefix argument, defaulting to 3)
  // and build an InfixExpr with the given text between each term as an infix operator.
  // 'final_operand_text' is used as the next to last operand if provided.
  do_infix_list(stack, infix_text, final_operand_text) {
    const expr_count = this._get_prefix_argument(3, stack.depth());
    const [new_stack, ...exprs] = stack.pop_exprs(expr_count);
    const infix_operator_expr = Expr.text_or_command(infix_text);
    let operand_exprs = exprs;
    if(final_operand_text) {
      // Splice in the final_operand if specified.
      const final_operand = Expr.text_or_command(final_operand_text);
      operand_exprs = operand_exprs
        .slice(0, expr_count-1)
        .concat([final_operand], operand_exprs.slice(expr_count-1));
    }
    return new_stack.push_expr(
      InfixExpr.combine_infix_all(operand_exprs, infix_operator_expr));
  }

  // Take [x_1, ..., x_n] from the stack and build a \substack{...} command.
  // This is treated internally as a special kind of ArrayExpr.
  do_substack(stack) {
    const expr_count = this._require_prefix_argument();
    const [new_stack, ...exprs] = stack.pop_exprs(expr_count);
    const row_exprs = exprs.map(expr => [expr]);  // Nx1 array
    return new_stack.push_expr(
      new ArrayExpr('substack', expr_count, 1, row_exprs));
  }

  // side: 'left' or 'right'
  // upper_or_lower: 'upper' or 'lower' or 'both'
  do_add_tensor_index(stack, side, upper_or_lower) {
    const arg_count = upper_or_lower === 'both' ? 2 : 1;
    const [new_stack, base_expr, ...new_index_exprs] =
          stack.pop_exprs(1+arg_count);
    const tensor_expr = TensorExpr.from_expr(base_expr);
    let upper_index_expr = null, lower_index_expr = null;
    switch(upper_or_lower) {
    case 'upper': upper_index_expr = new_index_exprs[0]; break;
    case 'lower': lower_index_expr = new_index_exprs[0]; break;
    case 'both': [lower_index_expr, upper_index_expr] = new_index_exprs; break;
    default: return this.error_flash_stack();  // shouldn't happen
    }
    const new_tensor_expr = tensor_expr.add_indices(
      side, upper_index_expr, lower_index_expr,
      side === 'left' /* put new indexes to left of any existing ones */);
    return new_stack.push_expr(new_tensor_expr);
  }

  // "Affix" an expression to a tensor on the given side ('left' or 'right').
  // Works like add_tensor_index, but attaches the expression to both
  // upper and lower indices as long as the corresponding slots are populated.
  // This is used to add commas and ellipses into the indices.
  do_affix_tensor_index(stack, side) {
    const [new_stack, base_expr, new_index_expr] = stack.pop_exprs(2);
    const tensor_expr = TensorExpr.from_expr(base_expr);
    const new_tensor_expr = tensor_expr.affix_index(
      side, new_index_expr, side === 'left');
    return new_stack.push_expr(new_tensor_expr);
  }

  // Swap upper (contravariant) and lower (covariant) indexes of a TensorExpr.
  // This will also swap superscripts and subscripts in a SubscriptSuperscriptExpr.
  do_swap_tensor_index_type(stack) {
    const [new_stack, expr] = stack.pop_exprs(1);
    let new_expr = expr;
    if(expr.is_tensor_expr())
      new_expr = expr.swap_lower_and_upper();
    else if(expr.is_subscriptsuperscript_expr())
      new_expr = new SubscriptSuperscriptExpr(
        expr.base_expr, expr.superscript_expr, expr.subscript_expr);
    return new_stack.push_expr(new_expr);
  }

  // Slide tensor indices towards the base expression.
  do_condense_tensor(stack) {
    const [new_stack, expr] = stack.pop_exprs(1);
    if(!expr.is_tensor_expr())
      return stack.type_error();
    return new_stack.push_expr(expr.condense());
  }

  // Copy stack top to an internal clipboard slot.
  // TODO: A prefix argument may be given to access other slots but prefix
  // arguments with stack commands highlight items on the stack which is bad UI.
  do_copy_to_clipboard(stack) {
    const [new_stack, item] = stack.pop_items(1);
    const clipboard = this.app_component.state.clipboard;
    const slot = this._get_prefix_argument(1, '*').toString();
    clipboard.set_slot(slot, item);
    if(slot === '1')
      this.notify("Copied to clipboard");
    else
      this.notify("Copied to clipboard slot " + slot);
    this.suppress_undo();
    return new_stack.push_item(item);
  }

  do_paste_from_clipboard(stack) {
    const clipboard = this.app_component.state.clipboard;
    const slot = this._get_prefix_argument(1, '*').toString();
    const item = clipboard.copy_from_slot(slot);
    if(item)
      return stack.push_item(item);
    else
      return this.error_flash_stack();
  }

  // Prompt for a LaTeX source string and put it on the stack as a TextExpr.
  do_paste_from_prompt(stack) {
    let code = window.prompt('Enter LaTeX code') || '';
    // Strip (ignore) any surrounding whitespace and $$ ... $$
    code = code.trim();
    let limit = 6;
    while(limit-- > 0) {
      if(code.startsWith('$')) code = code.slice(1);
      if(code.endsWith('$')) code = code.slice(0, code.length-1);
    }
    code = code.trim();  // to handle for example: "  $$  xyz  $$  "
    if(code.length === 0)
      return stack;
    // Add spaces around the code to protect against concatenation resulting
    // in invalid LaTeX code.  For example, pasting "\bullet" then
    // concatenating "x" would result in "\bulletx".  Normally, "\bullet" would
    // be a CommandExpr and this would correctly generate "\bullet x", but since
    // the pasted code is not parsed, we don't know to do that.
    // Adding spaces isn't perfect, but prevents most unintentional cases like this.
    code = [' ', code, ' '].join('');
    // Create the ExprItem with an explicit empty source_string;
    // this will inhibit editing with the minieditor.
    const item = new ExprItem(new TextExpr(code), null, '');
    return stack.push_item(item);
  }

  // Move items from the stack to the floating item(s) area.
  // Item count can be specified with a prefix argument (default=1).
  do_push_floating_item(stack) {
    const item_count = this._get_prefix_argument(1, stack.depth());
    const [new_stack, ...items] = stack.pop_items(item_count);
    return new_stack.push_floating_items(items);
  }

  // Inverse of do_push_floating_item().
  do_pop_floating_item(stack) {
    const item_count = this._get_prefix_argument(1, stack.floating_item_count());
    const [new_stack, ...items] = stack.pop_floating_items(item_count);
    return new_stack.push_all_items(items);
  }

  // See App.recenter_document()
  do_recenter_document(stack, screen_percentage_string) {
    const screen_percentage = parseInt(screen_percentage_string);
    this.app_component.recenter_document(screen_percentage);
    this.suppress_undo();
    return stack;
  }

  // direction_string: 'vertical' or 'horizontal'
  // percentage_string:
  //   - 'top' or 'bottom' to go to the beginning or end (vertical only)
  //   - or: percentage of the current popup height (or width) to scroll by
  do_scroll(stack, panel_name, direction_string, percentage_string) {
    // When the helptext is docked, redirect document scrolling commands
    // to the helptext container instead.
    if(this.settings.dock_helptext && panel_name === 'document_panel')
      panel_name = 'helptext_panel';
    // TODO: get elements from app_component.*_ref.current
    const panel_elt = document.getElementById(panel_name);
    if(!panel_elt) return;
    if(direction_string === 'vertical' &&
       ['top', 'bottom'].includes(percentage_string)) {
      if(percentage_string === 'top') panel_elt.scrollTop = 0;
      else panel_elt.scrollTop = panel_elt.scrollHeight;
      return stack;
    }
    else {
      const percentage = parseInt(percentage_string || '50') / 100.0;
      if(direction_string === 'vertical')
        panel_elt.scrollTop += Math.round(panel_elt.clientHeight * percentage);
      else if(direction_string === 'horizontal')
        panel_elt.scrollLeft += Math.round(panel_elt.clientWidth * percentage);
    }
  }

  // Scroll to the given DOM element (used to jump around in help).
  do_scroll_to(stack, element_id) {
    const elt = document.getElementById(element_id);
    if(elt) elt.scrollIntoView();
    return stack;
  }

  do_export_document_as_text(stack) {
    const items = this.app_state.document.items;
    this._do_export_items(items);
    return stack;
  }

  do_export_stack_items_as_text(stack) {
    const arg = this._get_prefix_argument(1, stack.depth());
    const [, ...items] = stack.pop_items(arg);
    this._do_export_items(items);
    return stack;
  }

  _do_export_items(items) {
    const exported_text = items
          .map(item => item.to_latex(true))
          .join("\n\n");
    navigator.clipboard.writeText(exported_text);
    this.notify([
      "Copied ", items.length.toString(), " item",
      (items.length === 1 ? "" : "s"),
      " to clipboard"].join(''));
    this.suppress_undo();
  }

  // Convert stack top expr into Python/SymPy source code for generating the
  // corresponding expr in SymPy, and copy it to the system clipboard.
  do_export_stack_item_as_sympy(stack) {
    const [, expr] = stack.pop_exprs(1);
    const exported_text = [
      pyodide_initcode_string,
      ExprToSymPy.expr_to_code(expr, 'build_expr')
    ].join("\n");
    navigator.clipboard.writeText(exported_text);
    this.notify('Copied SymPy code to clipboard');
    this.suppress_undo();
    return stack;
  }
}


export { InputContext };

