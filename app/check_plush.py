from backend.check_a2_ui import fixture
from playwright.sync_api import sync_playwright
from pathlib import Path


def main():
    shots = Path(__file__).parent / 'shots'
    shots.mkdir(exist_ok=True)
    with fixture() as port, sync_playwright() as p:
        browser = p.chromium.launch(channel='msedge')
        page = browser.new_page(viewport={'width':390,'height':844}, reduced_motion='no-preference')
        page.goto(f'http://127.0.0.1:{port}/', wait_until='networkidle')
        bun = page.locator('#bun')
        page.evaluate("""() => {
          const scene = document.querySelector('#scene');
          const freeze = () => scene.getAnimations({subtree:true}).forEach(a => {
            a.pause(); a.currentTime = 205;
          });
          freeze();
          document.querySelector('#bun').addEventListener('click',freeze);
        }""")
        page.screenshot(path=shots/'plush-idle.png')
        for style in ['hop','squish','jingle']:
            bun.click()
            assert bun.get_attribute('data-pet') == style
            assert page.locator('.plush-eyes').evaluate('el => getComputedStyle(el).opacity') == '1'
            assert page.locator('#plush-pose').evaluate('el => getComputedStyle(el).transform') != 'none'
            page.screenshot(path=shots/f'plush-{style}.png')
        page.wait_for_timeout(800)
        assert not bun.get_attribute('data-pet')
        page.emulate_media(reduced_motion='reduce')
        bun.click()
        assert not page.locator('#scene').evaluate('el => el.getAnimations({subtree:true}).length')
        browser.close()
        print('PASS visible plush reactions, reset and reduced motion')


if __name__ == '__main__':
    main()
