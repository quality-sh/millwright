import unittest
from importlib.util import find_spec

from decisions import FEATURES
from student import fit, predict, preferred


class StudentTest(unittest.TestCase):
    def test_risk_can_reverse_choice_without_becoming_a_speed_target(self):
        scores = {2: (.65, .01), 4: (.95, .2)}
        self.assertEqual(preferred(scores, penalty=0), 4)
        self.assertEqual(preferred(scores, penalty=1), 2)

    @unittest.skipUnless(find_spec('numpy'), 'training needs numpy')
    def test_small_models_fit_risk_and_masked_throughput(self):
        examples = []
        for i, (risk, speed) in enumerate([(0, .35), (0, .9), (1, None)]):
            x = [float(j == i) for j in range(len(FEATURES))]
            examples.append(dict(features=x, failure=risk, speed=speed, weight=1/3))
        for width in (0, 8):
            model = fit([dict(labels=examples)], hidden=width)
            self.assertEqual(len(model['layers']), 1 + int(width > 0))
            low, high, bad = [predict(model, e['features']) for e in examples]
            self.assertLess(high[1], .05)
            self.assertGreater(bad[1], .95)
            self.assertAlmostEqual(low[0], .35, delta=.05)
            self.assertAlmostEqual(high[0], .9, delta=.05)
            direct = fit([dict(labels=examples)], hidden=width, two_heads=False)
            self.assertLess(predict(direct, examples[-1]['features'])[0], .1)
            self.assertEqual(predict(direct, examples[-1]['features'])[1], 0)
