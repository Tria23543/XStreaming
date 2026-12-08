import React, {useCallback, useMemo} from 'react';
import {View, StyleSheet, Animated} from 'react-native';
import * as utils from './utils';
import {
  Gesture,
  GestureDetector,
  GestureStateChangeEvent,
  GestureTouchEvent,
  PanGestureHandlerEventPayload,
} from 'react-native-gesture-handler';
import {IReactNativeJoystickProps} from './types';

export const ReactNativeJoystick = ({
  onStart,
  onMove,
  onStop,
  color = '#000000',
  radius = 150,
  style,
  ...props
}: IReactNativeJoystickProps) => {
  const wrapperRadius = radius;
  const nippleRadius = wrapperRadius / 2;

  // P3-03: the knob position is an Animated.ValueXY held in a ref,
  // NOT React state. emitTouch updates it with setValue(), which
  // moves the knob through its transform without a setState — the
  // stick subtree no longer re-renders on every touch-move.
  const knobPositionRef = React.useRef(
    new Animated.ValueXY({
      x: wrapperRadius - nippleRadius,
      y: wrapperRadius - nippleRadius,
    }),
  );
  const knobPosition = knobPositionRef.current;

  // Whether this stick has reported an axis for the current gesture:
  // onFinalize (which drives handleTouchEnd) also fires when a
  // gesture FAILED before starting, and a stop emitted then would
  // centre a stick the touch never owned — so the zeroing stop is
  // gated on this flag. It is armed inside emitTouch by ANY event
  // that carries a touch, start OR move: the Pan gesture's onStart
  // event does not reliably carry changedTouches while its
  // onTouchesMove events do, so keying the release on the start
  // event alone could block the stop for a gesture that demonstrably
  // steered — leaving the axis locked at its last value after the
  // thumb lifted (user-reported on v6.3.9: steering stuck to one
  // side in Forza).
  const startedRef = React.useRef(false);

  // One computation for both start and move: a start used to report
  // a zeroed event, so a thumb landing already deflected registered
  // as centred until the first move event arrived.
  const emitTouch = useCallback(
    (event: GestureTouchEvent, type: 'start' | 'move') => {
      const e = event.changedTouches && event.changedTouches[0];
      if (!e) {
        return;
      }
      // Any touch-carrying event means this stick is reporting for
      // this gesture, so its release must send the zeroing stop.
      startedRef.current = true;
      const fingerX = e.x;
      const fingerY = e.y;
      let coordinates = {
        x: fingerX - nippleRadius,
        y: fingerY - nippleRadius,
      };

      // Axes are measured from the CENTRE of the stick, like the
      // knob position, angle and force below. They used to be
      // measured from the touch-START point, so wherever the thumb
      // landed became a dead zone of exactly that offset while the
      // knob already showed a deflection the game never received.
      let distX = fingerX - wrapperRadius;
      if (distX > 0 && distX > wrapperRadius) {
        distX = wrapperRadius;
      }
      if (distX < 0 && Math.abs(distX) > wrapperRadius) {
        distX = -wrapperRadius;
      }

      let distY = fingerY - wrapperRadius;
      if (distY > 0 && distY > wrapperRadius) {
        distY = wrapperRadius;
      }
      if (distY < 0 && Math.abs(distY) > wrapperRadius) {
        distY = -wrapperRadius;
      }

      const angle = utils.calcAngle(
        {x: fingerX, y: fingerY},
        {x: wrapperRadius, y: wrapperRadius},
      );

      let dist = utils.calcDistance(
        {x: wrapperRadius, y: wrapperRadius},
        {x: fingerX, y: fingerY},
      );

      dist = Math.min(dist, wrapperRadius);

      // Compute force from the clamped distance so it can never exceed 1.
      const force = dist / (nippleRadius * 2);
      if (dist === wrapperRadius) {
        coordinates = utils.findCoord(
          {x: wrapperRadius, y: wrapperRadius},
          dist,
          angle,
        );
        coordinates = {
          x: coordinates.x - nippleRadius,
          y: coordinates.y - nippleRadius,
        };
      }

      // P3-03: setValue on the Animated value — no re-render; the
      // payload callback below is unchanged.
      knobPosition.setValue({x: coordinates.x, y: coordinates.y});

      const payload = {
        dist: {
          x: distX / wrapperRadius,
          y: distY / wrapperRadius,
        },
        position: coordinates,
        angle: {
          radian: utils.degreesToRadians(angle),
          degree: angle,
        },
        force,
        type,
      };
      if (type === 'start') {
        onStart && onStart(payload);
      } else {
        onMove && onMove(payload);
      }
    },
    [nippleRadius, wrapperRadius, onMove, onStart, knobPosition],
  );

  const handleTouchMove = useCallback(
    (event: GestureTouchEvent) => emitTouch(event, 'move'),
    [emitTouch],
  );

  const handleTouchStart = useCallback(
    (
      event: GestureStateChangeEvent<PanGestureHandlerEventPayload>,
    ) => {
      // onStart delivers a state-change event, not a touch event:
      // it does not reliably carry changedTouches (see the
      // startedRef note above), and emitTouch already guards on
      // their absence — the cast only reconciles the two event
      // shapes at this boundary, the runtime path is unchanged.
      emitTouch(event as unknown as GestureTouchEvent, 'start');
    },
    [emitTouch],
  );

  const handleTouchEnd = useCallback(() => {
    // P3-03: re-centre through the Animated value, not state.
    knobPosition.setValue({
      x: wrapperRadius - nippleRadius,
      y: wrapperRadius - nippleRadius,
    });
    if (!startedRef.current) {
      return;
    }
    startedRef.current = false;
    onStop &&
      onStop({
        force: 0,
        dist: {
          x: 0,
          y: 0,
        },
        position: {
          x: 0,
          y: 0,
        },
        angle: {
          radian: 0,
          degree: 0,
        },
        type: 'stop',
      });
  }, [nippleRadius, wrapperRadius, onStop, knobPosition]);

  // Memoised: rebuilding the gesture object on every render made
  // GestureDetector tear down and re-register the recogniser
  // continuously. (Touch-moves no longer render at all — P3-03 —
  // but the gesture identity stays stable regardless.)
  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .minDistance(0)
        .onStart(handleTouchStart)
        // onFinalize alone: it fires after a normal end AND on cancellation,
        // so handleTouchEnd runs exactly once per gesture.
        .onFinalize(handleTouchEnd)
        .onTouchesMove(handleTouchMove),
    [handleTouchStart, handleTouchEnd, handleTouchMove],
  );
  // The StyleSheet itself is static per radius/colour: it used to be
  // recreated on every touch-move because the knob transform (x/y)
  // was baked into it. The transform is applied separately now.
  const styles = useMemo(
    () =>
      StyleSheet.create({
        wrapper: {
          width: 2 * radius,
          height: 2 * radius,
          borderRadius: radius,
          backgroundColor: `${color}55`,
          transform: [{rotateX: '180deg'}],
          // Flatten first: a style ARRAY (which callers may pass)
          // spread into an object would produce numeric keys and
          // silently lose every real property.
          ...(style ? StyleSheet.flatten(style) : {}),
        },
        nipple: {
          height: 2 * nippleRadius,
          width: 2 * nippleRadius,
          borderRadius: nippleRadius,
          backgroundColor: `${color}bb`,
          position: 'absolute',
        },
      }),
    [radius, color, nippleRadius, style],
  );

  // P3-03: the knob is an Animated.View whose transform comes
  // from the ValueXY — moving it never re-renders this component.
  const nippleStyle = [
    styles.nipple,
    {transform: knobPosition.getTranslateTransform()},
  ];

  return (
    <GestureDetector gesture={panGesture}>
      <View style={styles.wrapper} {...props}>
        <Animated.View
          pointerEvents="none"
          style={nippleStyle}></Animated.View>
      </View>
    </GestureDetector>
  );
};
