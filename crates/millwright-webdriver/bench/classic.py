"""Run with WD_URL pointing at a running server."""
import os
import tempfile
import unittest
from selenium import webdriver
from selenium.common.exceptions import NoAlertPresentException, NoSuchWindowException, UnexpectedAlertPresentException
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.support.ui import WebDriverWait


class Classic(unittest.TestCase):
    def session(self, behavior="dismiss and notify"):
        options = webdriver.ChromeOptions()
        options.unhandled_prompt_behavior = behavior
        driver = webdriver.Remote(os.environ["WD_URL"], options=options)
        self.addCleanup(lambda: driver.quit() if driver.session_id else None)
        return driver

    # @provenance verification: examples
    # @provenance rule: rule_mw_webdriver_windows
    def test_windows(self):
        a, b = self.session(), self.session()
        main = a.current_window_handle
        a.execute_script("window.open('about:blank')")
        WebDriverWait(a, 3).until(lambda d: len(d.window_handles) == 2)
        popup = next(h for h in a.window_handles if h != main)
        self.assertNotIn(popup, b.window_handles)
        with self.assertRaises(NoSuchWindowException):
            b.switch_to.window(popup)
        a.switch_to.window(popup)
        a.close()
        a.switch_to.window(main)
        a.switch_to.new_window('tab')
        self.assertEqual(len(a.window_handles), 2)
        a.quit()
        a.session_id = None
        self.assertEqual(len(b.window_handles), 1)

    def test_geometry(self):
        d = self.session()
        d.set_window_rect(10, 20, 911, 663)
        self.assertEqual(d.get_window_rect()['width'], 911)
        self.assertEqual(d.execute_script("return innerWidth"), 911)
        d.maximize_window()
        d.minimize_window()
        d.fullscreen_window()

    def test_actions(self):
        d = self.session()
        d.get('data:text/html,<button>hit</button><div style="height:2000px"></div>')
        d.execute_script("""
          window.counts = [0,0,0];
          ['dblclick','contextmenu','wheel'].forEach((type,i) =>
            addEventListener(type, e => {counts[i]++; e.preventDefault()}));
        """)
        target = d.find_element(By.TAG_NAME, 'button')
        webdriver.ActionChains(d).double_click(target).context_click(target).scroll_by_amount(0, 60).perform()
        WebDriverWait(d, 2).until(lambda d: d.execute_script('return counts') == [1,1,1])

    def test_dialogs(self):
        d = self.session()
        d.execute_script("window.reply=prompt('question')")
        alert = d.switch_to.alert
        self.assertEqual(alert.text, 'question')
        alert.send_keys('yes')
        alert.accept()
        self.assertEqual(d.execute_script("return reply"), 'yes')
        with self.assertRaises(NoAlertPresentException):
            d.switch_to.alert
        d.execute_script("confirm('close')")
        with self.assertRaises(UnexpectedAlertPresentException):
            _ = d.title
        self.assertEqual(d.title, '')

    def test_input(self):
        d = self.session()
        d.get('data:text/html,<input autofocus><input type=file><button disabled>go</button>')
        field, upload = d.find_elements(By.TAG_NAME, 'input')
        field.send_keys('abc', Keys.CONTROL, 'a', Keys.NULL, Keys.SHIFT, 'x')
        self.assertEqual(d.switch_to.active_element, field)
        self.assertEqual(field.get_property('value'), 'X')
        field.clear()
        text = " It's 2026-12-29: mAin ıİÀÇšø! "
        field.send_keys(text)
        self.assertEqual(field.get_property('value'), text)
        self.assertEqual(d.find_element(By.TAG_NAME, 'button').get_dom_attribute('disabled'), 'true')
        self.assertTrue(field.screenshot_as_png.startswith(b'\x89PNG'))
        with tempfile.NamedTemporaryFile() as f:
            upload.send_keys(f.name)
            self.assertEqual(d.execute_script('return arguments[0].files[0].name', upload),
                             os.path.basename(f.name))


if __name__ == '__main__':
    unittest.main()
